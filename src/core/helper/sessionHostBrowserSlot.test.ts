/**
 * A held browser slot's words on a computer that runs work, end to end on this
 * side: the real helper, connection and Pi conversation, a real wait list on a
 * moved clock, and the model's stub API (tests/helpers/sessionHostWorld.ts).
 * Intent: the captain's ask that a held slot expire after 5 minutes. The home
 * sends the words, and only this computer knows whether the hold still stands
 * as its model takes them (docs/task-browser.md, "Waiting for a free browser").
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  api,
  model,
  placed,
  sessionHostHooks,
  TASK,
} from "../../../tests/helpers/sessionHostWorld";
import { harness } from "../../../tests/helpers/taskBrowserStandIn";
import { SLOT_HOLD_MS } from "../browser/slotLine";
import { browserSlotWords } from "../prompts/browserSlot";
import { PlacedTasks } from "./placedTasks";

sessionHostHooks();

const HELD = browserSlotWords({ held: true });
const ENDED = browserSlotWords({ held: false, ended: true });
const OFFER = browserSlotWords({ held: true, offer: `browser-slot:run-1:${TASK}:1` });

/** This computer's wait list, with the task's turn just come, on a clock the case moves. */
async function turnCome() {
  const clock = { now: 1_000_000 };
  const line = harness({ max: 1, session: "run-1", now: () => clock.now });
  const ask = (task: string) =>
    line.browsers.forTask(task).navigate({ url: "http://localhost:5173/" });
  await ask("t1");
  await ask(TASK);
  await line.browsers.forTask("t1").close();
  const at = await placed({
    currentInput: (task, text) => line.browsers.currentInput(task, text),
  });
  await at.open();
  return { at, clock, line };
}

/** Every text the model's newest request holds, as the model reads it. */
function modelRead(): string {
  const texts = (value: unknown): string[] => {
    if (typeof value === "string") return [value];
    if (Array.isArray(value)) return value.flatMap(texts);
    return value && typeof value === "object" ? Object.values(value).flatMap(texts) : [];
  };
  return texts(api.requests.at(-1)?.body.messages).join("\n");
}

const reads = (at: Awaited<ReturnType<typeof placed>>) =>
  at.home.events.flatMap((record) =>
    record.event.type === "input_read" ? [record.event.textSha256] : [],
  );
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

describe('a held slot\'s words on a computer that runs work (docs/task-browser.md, "Waiting for a free browser")', () => {
  it.each([
    ["as sent while the slot is held", SLOT_HOLD_MS - 1, HELD, ENDED],
    ["as ended once the hold ran out on their way", SLOT_HOLD_MS, ENDED, HELD],
  ])("reach the model with a prompt %s", async (_how, waited, said, unsaid) => {
    const { at, clock } = await turnCome();
    model([{ text: "Noted." }]);
    clock.now += waited;
    await at.order("inf:session:prompt", [{ orderId: "rows:1", task: TASK, text: OFFER }]);
    await at.ended(1);
    expect(modelRead()).toContain(said);
    expect(modelRead()).not.toContain(unsaid);
    // The home knows the input by the words it sent, including its offer identity.
    await expect.poll(() => reads(at)).toContain(sha(OFFER));
  });

  it("reach a running turn as ended, and are reported read under the words sent", async () => {
    const { at, clock } = await turnCome();
    model([{ tools: [{ name: "note_progress", args: { text: "Working." } }] }, { text: "Done." }]);
    const working = at.home.hold("inf:work:progress");
    await at.order("inf:session:prompt", [{ orderId: "rows:1", task: TASK, text: "Start." }]);
    await working.reached;
    clock.now += SLOT_HOLD_MS;
    expect(
      await at.order("inf:session:steer", [{ orderId: "rows:2", task: TASK, text: OFFER }]),
    ).toEqual({ delivered: true });
    working.open();
    await at.ended(1);
    expect(modelRead()).toContain(ENDED);
    expect(modelRead()).not.toContain(HELD);
    await expect.poll(() => reads(at)).toContain(sha(OFFER));
  });

  it("keep two expired offers distinct when the model acknowledges both steers", async () => {
    const { at, clock, line } = await turnCome();
    expect((await line.browsers.reopen("t1")).ok).toBe(true);
    await line.browsers.forTask("t1").close();
    const second = line.slots.at(-1)?.slot;
    if (!second) throw new Error("No replacement offer was sent.");
    const later = browserSlotWords({ ...second, offer: second.once });
    expect(later).not.toBe(OFFER);
    model([{ tools: [{ name: "note_progress", args: { text: "Working." } }] }, { text: "Done." }]);
    const working = at.home.hold("inf:work:progress");
    await at.order("inf:session:prompt", [{ orderId: "rows:1", task: TASK, text: "Start." }]);
    await working.reached;
    clock.now += SLOT_HOLD_MS;
    await at.order("inf:session:steer", [{ orderId: "rows:2", task: TASK, text: OFFER }]);
    await at.order("inf:session:steer", [{ orderId: "rows:3", task: TASK, text: later }]);
    working.open();
    await at.ended(1);
    expect(modelRead()).toContain(ENDED);
    expect(modelRead()).not.toContain(HELD);
    // The ordered turn-end event is after both input-read events.
    expect(reads(at)).toEqual(expect.arrayContaining([sha(OFFER), sha(later)]));
  });

  it("go back to the home as it sent them when the turn ends before the model takes them", async () => {
    const { at, clock } = await turnCome();
    model([{ tools: [{ name: "note_progress", args: { text: "Working." } }] }]);
    const working = at.home.hold("inf:work:progress");
    await at.order("inf:session:prompt", [{ orderId: "rows:1", task: TASK, text: "Start." }]);
    await working.reached;
    clock.now += SLOT_HOLD_MS;
    await at.order("inf:session:steer", [{ orderId: "rows:2", task: TASK, text: OFFER }]);
    // A save before an update cuts the turn before its model takes the steer.
    const saved = at.order("inf:session:save-for-update", []);
    await expect.poll(() => new PlacedTasks(at.dataDir).state(TASK).updateStop).toBe("stopping");
    working.open();
    await saved;
    await at.ended(1);
    expect(at.home.events.at(-1)?.event).toMatchObject({
      type: "turn_ended",
      undelivered: [OFFER],
    });
  });
});
