import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { keptPagesIn } from "./keptPages";
import { type BrowserSlot, SLOT_HOLD_MS, SlotLine } from "./slotLine";

// The captain's five-minute hold starts with the wake, not a failed send attempt.
describe("the wait-list owner's first-send disposition", () => {
  function line() {
    let now = 1_000;
    const open = new Set(["t1", "t2", "t3", "t4"]);
    const folder = scratchDir("infinitary-slot-dispatch-");
    const kept = keptPagesIn((task) => join(folder, task));
    const timers: { ms: number; fire: () => void; cancelled: boolean }[] = [];
    const wakes: { task: string; slot: BrowserSlot; sent: (accepted: boolean) => void }[] = [];
    const owner = new SlotLine({
      max: 4,
      session: "run-1",
      open,
      kept,
      now: () => now,
      timer: (ms, fire) => {
        const timer = { ms, fire, cancelled: false };
        timers.push(timer);
        return () => {
          timer.cancelled = true;
        };
      },
      wake: (task, slot, sent) => {
        wakes.push({ task, slot, sent });
        return false;
      },
    });
    owner.join("t5");
    owner.join("t6");
    open.delete("t1");
    owner.settle();
    return {
      owner,
      kept,
      timers,
      wakes,
      advance: (ms: number) => {
        now += ms;
      },
    };
  }

  it("keeps an unsent place and starts its full clock only when the same offer leaves", () => {
    const h = line();
    expect(h.timers).toHaveLength(0);
    expect(h.wakes.map((wake) => wake.task)).toEqual(["t5"]);
    const offer = h.wakes[0];
    if (!offer) throw new Error("No first wake was offered.");
    h.advance(SLOT_HOLD_MS);
    h.owner.reconsider();
    expect(h.kept.waiting("t5")).toBe(1_000);
    expect(h.owner.take("t6")).toBe("held");
    expect(h.wakes).toHaveLength(1);
    offer.sent(true);
    expect(h.timers.map((timer) => timer.ms)).toEqual([SLOT_HOLD_MS]);
    h.advance(SLOT_HOLD_MS - 1);
    h.owner.settle();
    expect(h.kept.waiting("t5")).toBe(1_000);
    offer.sent(true);
    h.advance(1);
    h.owner.settle();
    expect(h.kept.waiting("t5")).toBeUndefined();
    expect(h.wakes.map((wake) => wake.task)).toEqual(["t5", "t6"]);
  });

  it("reoffers a permanently unsent wake without giving up its first place", () => {
    const h = line();
    expect(h.timers).toHaveLength(0);
    const first = h.wakes[0];
    if (!first) throw new Error("No first wake was offered.");
    first.sent(false);
    h.owner.reconsider();
    expect(h.kept.waiting("t5")).toBe(1_000);
    expect(h.wakes.map((wake) => wake.task)).toEqual(["t5", "t5"]);
    const second = h.wakes[1];
    if (!second) throw new Error("The unsent wake was not offered again.");
    expect(second.slot.once).not.toBe(first.slot.once);
    expect(h.owner.take("t6")).toBe("held");
  });
});
