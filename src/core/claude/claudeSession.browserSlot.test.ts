import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import {
  closes,
  interruptedResult,
  opens,
  result,
  says,
} from "../../../tests/helpers/claudeCrewmateScript";
import { codingSpec } from "../../../tests/helpers/codingSession";
import { deferred } from "../../../tests/helpers/deferred";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import {
  type SDKUserMessage,
  scriptedClaudeFactory,
  scriptedClaudeQuery,
  scriptedRecordsFlushed,
} from "../../../tests/helpers/scriptedClaudeQuery";
import { harness } from "../../../tests/helpers/taskBrowserStandIn";
import { SLOT_HOLD_MS } from "../browser/slotLine";
import { renderWakeInput } from "../orchestrator/wakes";
import { browserSlotWords } from "../prompts/browserSlot";
import type { ModelSession, SessionEvent } from "../session/session";
import type { ClaudeQueryFactory } from "./claudeQueryCore";

// Intent: docs/task-browser.md requires owner-clock validation at client consumption,
// original input-read and unresolved-steer identities, and literal ordinary quotations.
const sessions: ModelSession[] = [];
const releases: (() => void)[] = [];
afterEach(async () => {
  for (const release of releases.splice(0)) release();
  await Promise.all(sessions.splice(0).map((session) => session.dispose()));
  await scriptedRecordsFlushed();
});
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const HELD = browserSlotWords({ held: true });
const ENDED = browserSlotWords({ held: false, ended: true });
const done = () => result({ cost: 0.01, input: 10, output: 2 });

function consumed(message: SDKUserMessage): SDKUserMessage {
  // The client serializes the input; observations must not retain live property getters.
  return JSON.parse(JSON.stringify(message));
}

async function offered() {
  const clock = { now: 1_000_000 };
  const line = harness({ max: 1, now: () => clock.now });
  for (const task of ["busy", "waiting"])
    await line.browsers.forTask(task).navigate({ url: "http://localhost:5173/" });
  await line.browsers.forTask("busy").close();
  const slot = line.slots[0]?.slot;
  if (!slot) throw new Error("The task was not offered a browser.");
  const input = renderWakeInput({
    facts: { kind: "browser-slot", held: slot.held, offer: slot.once },
  });
  const spec = codingSpec({
    binding: { backend: "claude", accountId: "boxed-account" },
    cwd: scratchDir("infinitary-slot-work-"),
  });
  spec.currentInput = (input) => line.browsers.currentInput("waiting", input);
  return { clock, input, spec };
}

type Wait = "attachment" | "effort" | "client";
async function waitingAt(wait: Wait, kind: "prompt" | "steer") {
  const { clock, input, spec } = await offered();
  const reached = deferred<void>();
  const proceed = deferred<void>();
  releases.push(() => proceed.resolve());
  const taken: SDKUserMessage[] = [];
  const expected = kind === "prompt" ? 1 : 2;
  const scripted = scriptedClaudeQuery({
    onInput: (message, emit) => {
      const wire = consumed(message);
      taken.push(wire);
      opens(emit, wire);
      if (taken.length === expected) closes(emit, done());
    },
    onInterrupt: (emit) => closes(emit, interruptedResult),
  });
  let session: ModelSession | undefined;
  const query: ClaudeQueryFactory = (args) => {
    const queued = args.prompt;
    if (typeof queued === "string")
      throw new Error("A rolling session must supply an input stream.");
    const prompt =
      wait === "client"
        ? {
            async *[Symbol.asyncIterator]() {
              reached.resolve();
              await proceed.promise;
              yield* queued;
            },
          }
        : args.prompt;
    const attached = scripted.factory({ ...args, prompt });
    if (wait === "effort") {
      if (!session) throw new Error("No session opened before attachment.");
      session.setThinkingLevel("high");
      const apply = attached.applyFlagSettings.bind(attached);
      attached.applyFlagSettings = async (...args) => {
        reached.resolve();
        await proceed.promise;
        return apply(...args);
      };
    }
    return attached;
  };
  let armed = false;
  const factory = scriptedClaudeFactory({
    configDir: scratchDir("infinitary-slot-account-"),
    query,
    checkClient: async () => {
      if (armed && wait === "attachment") {
        reached.resolve();
        await proceed.promise;
      }
      return { state: "ready", executable: "/boxed/client" };
    },
  });
  session = await factory.open({ ...spec, thinking: { ...spec.thinking, perTurn: true } });
  sessions.push(session);
  const events: SessionEvent[] = [];
  session.subscribe((event) => events.push(event));
  armed = true;
  const turn =
    kind === "prompt"
      ? session.prompt(input.text, undefined, undefined, input.browserSlots)
      : session.prompt("Start.");
  if (kind === "steer") await session.steer(input.text, undefined, undefined, input.browserSlots);
  await reached.promise;
  return { clock, input, session, events, taken, turn, proceed };
}

describe("typed browser offers at the Claude client boundary", () => {
  for (const wait of ["attachment", "effort", "client"] as const) {
    it.each(["prompt", "steer"] as const)(
      `ends a %s offer after a ${wait} wait crosses its deadline`,
      async (kind) => {
        const at = await waitingAt(wait, kind);
        try {
          expect(at.taken).toEqual([]);
          at.clock.now += SLOT_HOLD_MS;
        } finally {
          at.proceed.resolve();
        }
        await at.turn;
        const expected = at.input.text.replace(HELD, ENDED);
        expect(at.taken.at(-1)?.message.content).toBe(expected);
        expect(
          at.events.filter((event) => event.type === "input_read").map((event) => event.textSha256),
        ).toContain(sha(at.input.text));
        const served = at.session.servedState();
        expect(kind === "prompt" ? served?.prompt?.textSha256 : served?.steers[0]?.textSha256).toBe(
          sha(expected),
        );
      },
    );
  }

  it("keeps a reservation that still stands when the client consumes it", async () => {
    const at = await waitingAt("client", "prompt");
    at.clock.now += SLOT_HOLD_MS - 1;
    at.proceed.resolve();
    await at.turn;
    expect(at.taken[0]?.message.content).toBe(at.input.text);
  });

  it.each(["prompt", "steer"] as const)(
    "keeps an exact marker quotation literal in ordinary %s input",
    async (kind) => {
      const { clock, input, spec } = await offered();
      const quote = `An exact quotation: ${input.text}`;
      const taken: SDKUserMessage[] = [];
      const scripted = scriptedClaudeQuery({
        onInput: (message, emit) => {
          const wire = consumed(message);
          taken.push(wire);
          opens(emit, wire);
          if (kind === "prompt" || taken.length === 2) closes(emit, done());
        },
        onInterrupt: (emit) => closes(emit, interruptedResult),
      });
      const session = await scriptedClaudeFactory({
        configDir: scratchDir("infinitary-slot-quote-"),
        query: scripted.factory,
      }).open(spec);
      sessions.push(session);
      clock.now += SLOT_HOLD_MS;
      const turn = session.prompt(kind === "prompt" ? quote : "Start.");
      if (kind === "steer") await session.steer(quote);
      await turn;
      expect(taken.at(-1)?.message.content).toBe(quote);
    },
  );

  it("returns an unread rewritten steer once and acknowledges a late read with only its original identity", async () => {
    const { clock, input, spec } = await offered();
    const started = deferred<void>();
    const lateRead = deferred<string>();
    let late = false;
    let last: SDKUserMessage | undefined;
    const scripted = scriptedClaudeQuery({
      onInput: (message, emit) => {
        const wire = consumed(message);
        if (!last) {
          opens(emit, wire);
          started.resolve();
        } else closes(emit, done());
        last = wire;
      },
      onInterrupt: (emit) => closes(emit, interruptedResult),
    });
    const session = await scriptedClaudeFactory({
      configDir: scratchDir("infinitary-slot-unread-"),
      query: scripted.factory,
    }).open(spec);
    sessions.push(session);
    session.subscribe((event) => {
      if (late && event.type === "input_read") lateRead.resolve(event.textSha256);
    });
    const turn = session.prompt("Start.");
    await started.promise;
    clock.now += SLOT_HOLD_MS;
    await session.steer(input.text, undefined, undefined, input.browserSlots);
    await turn;
    expect(last?.message.content).toBe(input.text.replace(HELD, ENDED));
    expect(session.takeUndeliveredSteers()).toEqual([input.text]);
    expect(session.takeUndeliveredSteers()).toEqual([]);
    if (!last) throw new Error("The client took no steer.");
    late = true;
    scripted.harness().emit(says.ack(last));
    expect(await lateRead.promise).toBe(sha(input.text));
  });
});
