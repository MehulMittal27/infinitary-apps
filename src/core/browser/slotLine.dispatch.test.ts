import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { keptPagesIn } from "./keptPages";
import { type BrowserSlot, SlotLine } from "./slotLine";

// docs/task-browser.md: a durable FIFO notification does not reserve capacity.
describe("a browser notification awaiting durable delivery", () => {
  function line(options: { uncertainAbort?: boolean } = {}) {
    const open = new Set(["t1", "t2", "t3", "t4"]);
    const folder = scratchDir("infinitary-notification-dispatch-");
    const kept = keptPagesIn((id) => join(folder, id));
    const committed = new Set<string>();
    const wakes: {
      task: string;
      slot: BrowserSlot;
      done: (delivered: boolean, uncertain?: boolean) => void;
      signal: AbortSignal;
    }[] = [];
    const owner = new SlotLine({
      max: 4,
      open,
      kept,
      now: () => 1_000,
      queued: (_task, once) => committed.has(once),
      wake: (task, slot, done, signal) => {
        signal.addEventListener("abort", () => done(false, options.uncertainAbort === true));
        wakes.push({ task, slot, done, signal });
        return false;
      },
    });
    owner.join("t5");
    owner.join("t6");
    open.delete("t1");
    owner.settle();
    return { owner, open, kept, wakes, committed };
  }

  it("keeps the place until acknowledgement without starting a second pending send", () => {
    const h = line();
    expect(h.wakes.map((wake) => wake.task)).toEqual(["t5"]);
    expect(h.kept.waiting("t5")?.since).toBe(1_000);
    h.owner.reconsider();
    expect(h.wakes).toHaveLength(1);
    h.wakes[0]?.done(true);
    expect(h.kept.waiting("t5")).toBeUndefined();
    expect(h.owner.has("t5")).toBe(false);
  });

  it("retries a rejected notification by the same name and still permits another open", () => {
    const h = line();
    h.wakes[0]?.done(false);
    h.owner.reconsider();
    expect(h.wakes).toHaveLength(2);
    expect(h.wakes[1]?.slot.once).toBe(h.wakes[0]?.slot.once);
    const taken = h.owner.take("newcomer");
    expect(typeof taken).toBe("function");
    if (typeof taken === "function") taken();
  });

  it("rejoins an acknowledged task at the tail without letting a repeated old acknowledgement erase it", () => {
    const h = line();
    const taken = h.owner.take("newcomer");
    expect(typeof taken).toBe("function");
    h.open.add("newcomer");
    if (typeof taken === "function") taken();
    h.wakes[0]?.done(true);
    h.owner.join("t5");
    h.wakes[0]?.done(true);
    expect(h.owner.has("t5")).toBe(true);
    h.open.delete("t2");
    h.owner.settle();
    expect(h.wakes.map((wake) => wake.task)).toEqual(["t5", "t6"]);
    h.wakes[1]?.done(true);
    h.open.delete("t3");
    h.owner.settle();
    expect(h.wakes.map((wake) => wake.task)).toEqual(["t5", "t6", "t5"]);
    expect(h.wakes[2]?.slot.once).not.toBe(h.wakes[0]?.slot.once);
  });

  it("preserves an unconfirmed place and name across duplicate refusals and rejected delivery", () => {
    const h = line();
    const original = h.kept.waiting("t5");
    h.owner.join("t5");
    expect(h.kept.waiting("t5")).toEqual(original);
    h.wakes[0]?.done(false);
    h.owner.join("t5");
    h.owner.reconsider();
    expect(h.wakes.map((wake) => wake.task)).toEqual(["t5", "t5"]);
    expect(h.wakes[1]?.slot.once).toBe(original?.once);
    h.wakes[0]?.done(true);
    expect(h.owner.has("t5")).toBe(true);
    h.wakes[1]?.done(true);
    expect(h.owner.has("t5")).toBe(false);
  });

  it("restores the original named place after owner shutdown without recording acknowledgement", async () => {
    const h = line();
    const original = h.wakes[0]?.slot.once;
    h.owner.close();
    const restored: { task: string; slot: BrowserSlot }[] = [];
    const next = new SlotLine({
      max: 4,
      open: new Set<string>(),
      now: () => 1_000,
      kept: h.kept,
      wake: (task, slot) => {
        restored.push({ task, slot });
      },
    });
    next.resume(["t6", "t5"]);
    await Promise.resolve();
    expect(restored.map((wake) => wake.task)).toEqual(["t5", "t6"]);
    expect(restored[0]?.slot.once).toBe(original);
    expect(h.wakes[0]?.signal.aborted).toBe(true);
  });

  it("retires an unspent wake and notifies the next waiter without another capacity event", () => {
    const h = line();
    h.owner.leave("t5");
    expect(h.wakes[0]?.signal.aborted).toBe(true);
    expect(h.kept.waiting("t5")).toBeUndefined();
    expect(h.wakes.map((wake) => wake.task)).toEqual(["t5", "t6"]);
    h.wakes[0]?.done(true);
    expect(h.owner.has("t6")).toBe(true);
  });

  it("does not pass on an opportunity already consumed by another open", () => {
    const h = line();
    const taken = h.owner.take("newcomer");
    expect(typeof taken).toBe("function");
    h.open.add("newcomer");
    if (typeof taken === "function") taken();
    h.owner.leave("t5");
    expect(h.wakes.map((wake) => wake.task)).toEqual(["t5"]);
  });

  it("preserves a committed-before-ack refusal as a new tail place", async () => {
    const h = line({ uncertainAbort: true });
    const old = h.kept.waiting("t5");
    if (!old) throw new Error("No original wait was saved.");
    h.committed.add(old.once);
    const taken = h.owner.take("newcomer");
    expect(typeof taken).toBe("function");
    h.open.add("newcomer");
    if (typeof taken === "function") taken();
    await h.owner.confirmWake("t5");
    h.owner.join("t5");
    const again = h.kept.waiting("t5");
    expect(again?.once).not.toBe(old.once);
    expect(again?.since).toBe(1_002);
    h.wakes[0]?.done(true);
    expect(h.kept.waiting("t5")).toEqual(again);
    h.open.delete("t2");
    h.owner.settle();
    expect(h.wakes.map((wake) => wake.task)).toEqual(["t5", "t6"]);
    h.wakes[1]?.done(true);
    h.open.delete("t3");
    h.owner.settle();
    expect(h.wakes.map((wake) => wake.task)).toEqual(["t5", "t6", "t5"]);
    expect(h.wakes[2]?.slot.once).toBe(again?.once);
  });

  it("keeps an uncommitted repeat in its original place after reading the receipt", async () => {
    const h = line();
    const old = h.kept.waiting("t5");
    await h.owner.confirmWake("t5");
    h.owner.join("t5");
    expect(h.kept.waiting("t5")).toEqual(old);
    h.wakes[0]?.done(true);
    expect(h.owner.has("t5")).toBe(false);
  });

  it("does not refund an uncertain transmission on departure", () => {
    const h = line({ uncertainAbort: true });
    h.owner.leave("t5");
    expect(h.wakes[0]?.signal.aborted).toBe(true);
    expect(h.wakes.map((wake) => wake.task)).toEqual(["t5"]);
    h.owner.reconsider();
    expect(h.wakes).toHaveLength(1);
    expect(h.kept.waiting("t5")).toBeUndefined();
    h.open.delete("t2");
    h.owner.settle();
    expect(h.wakes.map((wake) => wake.task)).toEqual(["t5", "t6"]);
  });

  it("keeps uncertainty from an earlier attempt after a later confirmed rejection", () => {
    const h = line();
    h.wakes[0]?.done(false, true);
    h.owner.reconsider();
    h.wakes[1]?.done(false);
    h.owner.leave("t5");
    expect(h.wakes.map((wake) => wake.task)).toEqual(["t5", "t5"]);
  });

  it("does not let a younger enqueue overtake an older rejected notification", () => {
    const h = line();
    h.open.delete("t2");
    h.owner.settle();
    expect(h.wakes.map((wake) => wake.task)).toEqual(["t5"]);
    h.wakes[0]?.done(false);
    h.owner.reconsider();
    expect(h.wakes.map((wake) => wake.task)).toEqual(["t5", "t5"]);
    h.wakes[1]?.done(true);
    h.owner.reconsider();
    expect(h.wakes.map((wake) => wake.task)).toEqual(["t5", "t5", "t6"]);
  });

  it("notifies the next FIFO place when another browser stops", () => {
    const h = line();
    h.open.delete("t2");
    h.owner.settle();
    expect(h.wakes.map((wake) => wake.task)).toEqual(["t5"]);
    h.wakes[0]?.done(true);
    h.owner.reconsider();
    expect(h.wakes.map((wake) => wake.task)).toEqual(["t5", "t6"]);
    h.wakes[1]?.done(true);
    expect(h.kept.waiting("t5")).toBeUndefined();
    expect(h.kept.waiting("t6")).toBeUndefined();
  });
});
