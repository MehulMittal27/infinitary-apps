import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { keptPagesIn } from "./keptPages";
import { type BrowserSlot, SlotLine } from "./slotLine";

// docs/task-browser.md: a durable FIFO notification does not reserve capacity.
describe("a browser notification awaiting durable delivery", () => {
  function line() {
    const open = new Set(["t1", "t2", "t3", "t4"]);
    const folder = scratchDir("infinitary-notification-dispatch-");
    const kept = keptPagesIn((id) => join(folder, id));
    const wakes: { task: string; slot: BrowserSlot; done: (delivered: boolean) => void }[] = [];
    const owner = new SlotLine({
      max: 4,
      session: "run-1",
      open,
      kept,
      now: () => 1_000,
      wake: (task, slot, done) => {
        wakes.push({ task, slot, done });
        return false;
      },
    });
    owner.join("t5");
    owner.join("t6");
    open.delete("t1");
    owner.settle();
    return { owner, open, kept, wakes };
  }

  it("keeps the place until acknowledgement without starting a second pending send", () => {
    const h = line();
    expect(h.wakes.map((wake) => wake.task)).toEqual(["t5"]);
    expect(h.kept.waiting("t5")).toBe(1_000);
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

  it("rejoins a refused notified task at the tail even before its old acknowledgement arrives", () => {
    const h = line();
    const taken = h.owner.take("newcomer");
    expect(typeof taken).toBe("function");
    h.open.add("newcomer");
    if (typeof taken === "function") taken();
    h.owner.join("t5");
    h.wakes[0]?.done(true);
    expect(h.owner.has("t5")).toBe(true);
    h.open.delete("t2");
    h.owner.settle();
    expect(h.wakes.map((wake) => wake.task)).toEqual(["t5", "t6"]);
    h.open.delete("t3");
    h.owner.settle();
    expect(h.wakes.map((wake) => wake.task)).toEqual(["t5", "t6", "t5"]);
    expect(h.wakes[2]?.slot.once).not.toBe(h.wakes[0]?.slot.once);
  });

  it("notifies the next FIFO place when another browser stops", () => {
    const h = line();
    h.open.delete("t2");
    h.owner.settle();
    expect(h.wakes.map((wake) => wake.task)).toEqual(["t5", "t6"]);
    h.wakes[1]?.done(true);
    h.wakes[0]?.done(true);
    expect(h.kept.waiting("t5")).toBeUndefined();
    expect(h.kept.waiting("t6")).toBeUndefined();
  });
});
