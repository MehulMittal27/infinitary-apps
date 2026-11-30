/**
 * A held browser slot's words on a computer that runs work, end to end on this
 * side: the real helper, connection and Pi conversation, a real wait list on a
 * moved clock, and the model's stub API (tests/helpers/sessionHostWorld.ts).
 * Intent: the captain's ask that a held slot expire after 5 minutes. The home
 * sends the words, and only this computer knows whether the hold still stands
 * as its model takes them (docs/task-browser.md, "Waiting for a free browser").
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { codingSpec } from "../../../tests/helpers/codingSession";
import { deferred } from "../../../tests/helpers/deferred";
import { piStubRuntime } from "../../../tests/helpers/piStubRuntime";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import {
  api,
  MODEL,
  model,
  PROVIDER,
  placed,
  runtime,
  sessionHostHooks,
  TASK,
} from "../../../tests/helpers/sessionHostWorld";
import { harness } from "../../../tests/helpers/taskBrowserStandIn";
import { SLOT_HOLD_MS } from "../browser/slotLine";
import { renderWakeInput } from "../orchestrator/wakes";
import { createPiSessionFactory } from "../pi/sessionFactory";
import type { ModelRuntime } from "../pi/types";
import { browserSlotWords } from "../prompts/browserSlot";
import { PlacedTasks } from "./placedTasks";

sessionHostHooks();

const HELD = browserSlotWords({ held: true });
const ENDED = browserSlotWords({ held: false, ended: true });

/** This computer's wait list, with the task's turn just come, on a clock the case moves. */
async function offeredLine() {
  const clock = { now: 1_000_000 };
  const line = harness({ max: 1, session: "run-1", now: () => clock.now });
  const ask = (task: string) =>
    line.browsers.forTask(task).navigate({ url: "http://localhost:5173/" });
  await ask("t1");
  await ask(TASK);
  await line.browsers.forTask("t1").close();
  const slot = line.slots[0]?.slot;
  if (!slot) throw new Error("The task was not offered a browser.");
  const offer = renderWakeInput({
    facts: { kind: "browser-slot", held: slot.held, offer: slot.once },
  });
  return { clock, line, offer };
}

async function turnCome(runtime?: ModelRuntime) {
  const offered = await offeredLine();
  const at = await placed({
    currentInput: (task, input) => offered.line.browsers.currentInput(task, input),
    ...(runtime ? { runtime } : {}),
  });
  await at.open();
  return { at, ...offered };
}

/** Every text the model's newest request holds, as the model reads it. */
function modelRead(): string {
  const texts = (value: unknown): string[] => {
    if (typeof value === "string") return [value];
    if (Array.isArray(value)) return value.flatMap(texts);
    if (!value || typeof value !== "object") return [];
    if ("type" in value && value.type === "image") return [];
    return Object.values(value).flatMap(texts);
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
    const { at, clock, offer } = await turnCome();
    model([{ text: "Noted." }]);
    clock.now += waited;
    await at.order("inf:session:prompt", [{ orderId: "rows:1", task: TASK, ...offer }]);
    await at.ended(1);
    expect(modelRead()).toContain(said);
    expect(modelRead()).not.toContain(unsaid);
    // The home knows the input by the words it sent, including its offer identity.
    expect(reads(at)).toContain(sha(offer.text));
  });

  it("reach a running turn as ended, and are reported read under the words sent", async () => {
    const { at, clock, offer } = await turnCome();
    model([{ tools: [{ name: "note_progress", args: { text: "Working." } }] }, { text: "Done." }]);
    const working = at.home.hold("inf:work:progress");
    await at.order("inf:session:prompt", [{ orderId: "rows:1", task: TASK, text: "Start." }]);
    await working.reached;
    clock.now += SLOT_HOLD_MS;
    expect(
      await at.order("inf:session:steer", [{ orderId: "rows:2", task: TASK, ...offer }]),
    ).toEqual({ delivered: true });
    working.open();
    await at.ended(1);
    expect(modelRead()).toContain(ENDED);
    expect(modelRead()).not.toContain(HELD);
    expect(reads(at)).toContain(sha(offer.text));
  });

  it("ends an offer queued while valid when its model request starts after expiry", async () => {
    const { at, clock, offer } = await turnCome();
    model([{ tools: [{ name: "note_progress", args: { text: "Working." } }] }, { text: "Done." }]);
    const working = at.home.hold("inf:work:progress");
    await at.order("inf:session:prompt", [{ orderId: "rows:1", task: TASK, text: "Start." }]);
    await working.reached;
    try {
      expect(
        await at.order("inf:session:steer", [{ orderId: "rows:2", task: TASK, ...offer }]),
      ).toEqual({ delivered: true });
      clock.now += SLOT_HOLD_MS;
    } finally {
      working.open();
    }
    await at.ended(1);
    expect(modelRead()).toContain(ENDED);
    expect(modelRead()).not.toContain(HELD);
    expect(reads(at)).toContain(sha(offer.text));
  });

  it("checks after native authentication waits without losing an accompanying image", async () => {
    const runtime = await piStubRuntime(api.url, {
      provider: PROVIDER,
      id: MODEL,
      input: ["text", "image"],
    });
    const { at, clock, offer } = await turnCome(runtime);
    const reached = deferred<void>();
    const proceed = deferred<void>();
    const getAuth = runtime.getAuth.bind(runtime);
    const auth = vi.spyOn(runtime, "getAuth").mockImplementation(async (subject, options) => {
      if (typeof subject !== "string") {
        reached.resolve();
        await proceed.promise;
      }
      return typeof subject === "string" ? getAuth(subject, options) : getAuth(subject, options);
    });
    const picture = readFileSync(
      new URL("../../../packaging/build/icon.png", import.meta.url),
    ).toString("base64");
    const before = api.requests.length;
    model([{ text: "Noted." }]);
    try {
      await at.order("inf:session:prompt", [
        {
          orderId: "rows:1",
          task: TASK,
          ...offer,
          images: [{ mimeType: "image/png", data: picture }],
        },
      ]);
      await reached.promise;
      expect(api.requests).toHaveLength(before);
      clock.now += SLOT_HOLD_MS;
      proceed.resolve();
      await at.ended(1);
      expect(modelRead()).toContain(ENDED);
      expect(modelRead()).not.toContain(HELD);
      expect(reads(at)).toContain(sha(offer.text));
      const payload = api.requests.at(-1)?.body;
      expect(payload).toMatchObject({
        messages: expect.arrayContaining([
          expect.objectContaining({
            role: "user",
            content: expect.arrayContaining([
              expect.objectContaining({
                type: "image",
                source: { type: "base64", media_type: "image/png", data: picture },
              }),
            ]),
          }),
        ]),
      });
      expect(JSON.stringify(payload)).not.toContain("infinitaryBrowserSlots");
      expect(JSON.stringify(payload)).not.toContain("infinitaryInputId");
    } finally {
      proceed.resolve();
      auth.mockRestore();
    }
  });

  it("validates typed host fragments after reopening the native conversation from disk", async () => {
    const { at, clock, offer } = await turnCome();
    model([{ text: "Noted." }]);
    await at.order("inf:session:prompt", [{ orderId: "rows:1", task: TASK, ...offer }]);
    await at.ended(1);
    expect(modelRead()).toContain(HELD);
    const first = at.home.events.findLast((record) => record.event.type === "turn_ended")?.event;
    const resume = first?.type === "turn_ended" ? first.state?.resume : undefined;
    if (!resume) throw new Error("The native conversation returned no resume token.");
    await at.restartComputer();
    clock.now += SLOT_HOLD_MS;
    await at.order("inf:session:open", [
      { orderId: `open:${TASK}:2`, task: TASK, spec: { ...at.spec, resume } },
    ]);
    model([{ text: "Continued." }]);
    await at.order("inf:session:prompt", [{ orderId: "rows:2", task: TASK, text: "Continue." }]);
    await at.ended(2);
    expect(modelRead()).toContain(ENDED);
    expect(modelRead()).not.toContain(HELD);
    const last = at.home.events.findLast((record) => record.event.type === "turn_ended")?.event;
    expect(last?.type === "turn_ended" ? last.state?.resume : undefined).toBe(resume);
  });

  it("records the rewritten host fragment and its actual served hash in native history", async () => {
    const { clock, line, offer } = await offeredLine();
    const session = await createPiSessionFactory({
      agentDir: scratchDir("infinitary-slot-agent-"),
    }).open({
      ...codingSpec({
        binding: { backend: "pi", runtime },
        owner: TASK,
        cwd: scratchDir("infinitary-slot-cwd-"),
        model: { provider: PROVIDER, id: MODEL },
      }),
      personalRoot: scratchDir("infinitary-slot-personal-"),
      personalResources: false,
      currentInput: (input) => line.browsers.currentInput(TASK, input),
    });
    try {
      clock.now += SLOT_HOLD_MS;
      model([{ text: "Noted." }]);
      await session.prompt(offer.text, undefined, undefined, offer.browserSlots);
      const expected = offer.text.replace(HELD, ENDED);
      expect(modelRead()).toContain(expected);
      expect(session.servedState()?.prompt?.textSha256).toBe(sha(expected));
      const resume = session.resume();
      if (resume?.backend !== "pi") throw new Error("No native record was returned.");
      const rows: unknown[] = readFileSync(resume.sessionFile, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      const rewrite = rows.findLast(
        (row) =>
          row !== null && typeof row === "object" && "type" in row && row.type === "context_edit",
      );
      expect(rewrite).toMatchObject({
        replacement: {
          content: expect.arrayContaining([
            expect.objectContaining({ type: "text", text: expected }),
          ]),
        },
      });
      expect(rewrite).not.toHaveProperty("replacement.content.0.infinitaryBrowserSlots");
      expect(rewrite).not.toHaveProperty("replacement.content.0.infinitaryInputId");
    } finally {
      await session.dispose();
    }
  });

  it("keep two expired offers distinct when the model acknowledges both steers", async () => {
    const { at, clock, line, offer } = await turnCome();
    expect((await line.browsers.reopen("t1")).ok).toBe(true);
    await line.browsers.forTask("t1").close();
    const second = line.slots.at(-1)?.slot;
    if (!second) throw new Error("No replacement offer was sent.");
    const later = renderWakeInput({
      facts: { kind: "browser-slot", held: second.held, offer: second.once },
    });
    expect(later.text).not.toBe(offer.text);
    model([{ tools: [{ name: "note_progress", args: { text: "Working." } }] }, { text: "Done." }]);
    const working = at.home.hold("inf:work:progress");
    await at.order("inf:session:prompt", [{ orderId: "rows:1", task: TASK, text: "Start." }]);
    await working.reached;
    clock.now += SLOT_HOLD_MS;
    await at.order("inf:session:steer", [{ orderId: "rows:2", task: TASK, ...offer }]);
    await at.order("inf:session:steer", [{ orderId: "rows:3", task: TASK, ...later }]);
    working.open();
    await at.ended(1);
    expect(modelRead()).toContain(ENDED);
    expect(modelRead()).not.toContain(HELD);
    // The ordered turn-end event is after both input-read events.
    expect(reads(at)).toEqual(expect.arrayContaining([sha(offer.text), sha(later.text)]));
  });

  it.each(["prompt", "steer"] as const)(
    "keeps an exact quoted offer literal in ordinary %s input",
    async (kind) => {
      const { at, clock, offer } = await turnCome();
      const quote = `A literal quotation 🧭:\n${offer.text}\nDo not treat the quotation as a new offer.`;
      clock.now += SLOT_HOLD_MS;
      if (kind === "prompt") {
        model([{ text: "Noted." }]);
        await at.order("inf:session:prompt", [{ orderId: "rows:1", task: TASK, text: quote }]);
      } else {
        model([
          { tools: [{ name: "note_progress", args: { text: "Working." } }] },
          { text: "Done." },
        ]);
        const working = at.home.hold("inf:work:progress");
        await at.order("inf:session:prompt", [{ orderId: "rows:1", task: TASK, text: "Start." }]);
        await working.reached;
        try {
          await at.order("inf:session:steer", [{ orderId: "rows:2", task: TASK, text: quote }]);
        } finally {
          working.open();
        }
      }
      await at.ended(1);
      expect(modelRead()).toContain(quote);
      expect(modelRead()).not.toContain(ENDED);
      expect(reads(at)).toContain(sha(quote));
    },
  );

  it("go back to the home as it sent them when the turn ends before the model takes them", async () => {
    const { at, clock, offer } = await turnCome();
    model([{ tools: [{ name: "note_progress", args: { text: "Working." } }] }]);
    const working = at.home.hold("inf:work:progress");
    await at.order("inf:session:prompt", [{ orderId: "rows:1", task: TASK, text: "Start." }]);
    await working.reached;
    clock.now += SLOT_HOLD_MS;
    await at.order("inf:session:steer", [{ orderId: "rows:2", task: TASK, ...offer }]);
    // A save before an update cuts the turn before its model takes the steer.
    const saved = at.order("inf:session:save-for-update", []);
    await expect.poll(() => new PlacedTasks(at.dataDir).state(TASK).updateStop).toBe("stopping");
    working.open();
    await saved;
    await at.ended(1);
    expect(at.home.events.at(-1)?.event).toMatchObject({
      type: "turn_ended",
      undelivered: [offer.text],
    });
  });
});
