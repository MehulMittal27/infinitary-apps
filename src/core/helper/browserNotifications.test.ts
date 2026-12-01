import { join } from "node:path";
import type { InvokeRequest, InvokeResponse, WorkInvokeChannel } from "@shared/ipc";
import { workRequests } from "@shared/work";
import { describe, expect, it, vi } from "vitest";
import { startStubApi } from "../../../tests/helpers/anthropicDialect";
import { claimedPort } from "../../../tests/helpers/claimedPort";
import { deferred } from "../../../tests/helpers/deferred";
import { piStubRuntime } from "../../../tests/helpers/piStubRuntime";
import { type PlacedHome, startPlacedHome } from "../../../tests/helpers/placedHome";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { FakePage, flush } from "../../../tests/helpers/taskBrowserStandIn";
import { TASK_BROWSER_COMMAND_MS } from "../browser/crewmateCommands";
import { keptPagesIn } from "../browser/keptPages";
import { CONTRACT_CHANGES } from "../connection/contractChanges";
import * as dial from "../devices/dial";
import { DevicePairing } from "../devices/pairing";
import { Ticker } from "../orchestrator/ticker";
import { PI_CONTROL_PROFILE } from "../pi/controlProfile";
import { PlacedBrowsers } from "../placed/placedBrowsers";
import { seedTask } from "../tasks/seedTask";
import { type Conversations, startConversations } from "./conversations";
import { joinHome } from "./join";
import { PlacedTasks } from "./placedTasks";
import { type HelperRun, startHelper } from "./run";

async function startupWorld() {
  const isolatedHome = scratchDir("infinitary-browser-home-");
  vi.stubEnv("HOME", isolatedHome);
  vi.stubEnv("CLAUDE_CONFIG_DIR", join(isolatedHome, "claude"));
  const registrations = vi.spyOn(Ticker.prototype, "register");
  const api = await startStubApi(() => true);
  const runtime = await piStubRuntime(api.url, {
    provider: "browser-fixture",
    id: "browser-model",
  });
  let home: PlacedHome;
  let changes: readonly string[] = CONTRACT_CHANGES.names;
  const dataDir = scratchDir("infinitary-browser-work-");
  const records = new PlacedTasks(dataDir);
  const kept = keptPagesIn((task) => records.folders(task).root);
  const pairing = new DevicePairing({
    dir: join(scratchDir("infinitary-browser-pairing-"), "devices"),
    onProblem: () => {},
    interfaces: () => ({}),
    ownUid: 501,
  });
  const port = await claimedPort();
  const attempts: { task: string; once: string }[] = [];
  const logs: string[] = [];
  const probeHome = dial.probeHome;
  const probes = vi.spyOn(dial, "probeHome").mockImplementation(async (...args) => {
    try {
      return await probeHome(...args);
    } catch (error) {
      logs.push(`Home probe failed: ${String(error)}`);
      throw error;
    }
  });
  let acknowledgement: Promise<void> | undefined;
  let receiptRead: Promise<void> | undefined;
  let releaseReceipt: (() => void) | undefined;
  let release: (() => void) | undefined;
  let run: HelperRun | undefined;
  let held: Conversations | undefined;
  let ask: Parameters<typeof startConversations>[0]["ask"] | undefined;
  const replies: { task: string; once: string; queued: boolean }[] = [];
  const receiptReads: { task: string; once: string }[] = [];
  const sink = new PlacedBrowsers({
    devices: {
      ask: async () => undefined,
      onWorkDevice: () => () => {},
      version: () => undefined,
    },
    deviceOf: (task) => home.tasks.get(task)?.deviceId ?? undefined,
    nameOf: () => "Work computer",
    note: () => {},
    onChange: () => {},
    onReturned: () => {},
    onSlot: (task, slot) => home.supervisor.cardActions.browserSlot(task, slot),
    onSlotQueued: (task, once) => home.supervisor.cardActions.browserSlotQueued(task, once),
    log: (line) => logs.push(line),
  });
  home = startPlacedHome({
    userData: isolatedHome,
    port,
    pairing: () => pairing,
    connectionChanges: () => changes,
    now: Date.now,
    binding: { backend: "pi", runtime },
    profiles: { pi: PI_CONTROL_PROFILE },
    browsers: () => sink,
  });
  const answer = home.placed.answer.bind(home.placed);
  const answering = vi.spyOn(home.placed, "answer");
  answering.mockImplementation(
    async <C extends WorkInvokeChannel>(
      device: string,
      channel: C,
      request: InvokeRequest<C>[0],
    ): Promise<InvokeResponse<C>> => {
      const event =
        channel === "inf:work:browser-event"
          ? workRequests["inf:work:browser-event"].request.parse([request])[0]
          : undefined;
      if (event?.event.kind === "slot") attempts.push({ task: event.task, once: event.event.once });
      const response = await answer(device, channel, request);
      if (channel === "inf:work:browser-slot-queued") {
        receiptReads.push(workRequests["inf:work:browser-slot-queued"].request.parse([request])[0]);
        await receiptRead;
      }
      if (event?.event.kind === "slot") {
        const receipt = workRequests["inf:work:browser-event"].response.parse(response);
        if (receipt.queued === undefined)
          throw new Error("The production callback returned no receipt.");
        replies.push({ task: event.task, once: event.event.once, queued: receipt.queued });
        await acknowledgement;
      }
      return response;
    },
  );
  async function listen() {
    await home.listen();
    await home.settled();
  }
  async function stop() {
    const before = run;
    run = undefined;
    await before?.stop();
    held = undefined;
  }
  async function start() {
    const ready = deferred<Conversations>();
    const started = startHelper({
      dataDir,
      say: () => {},
      retryMs: [20],
      browser: {
        host: { open: async (input) => new FakePage(input) },
        spawner: {
          spawn: () => {
            throw new Error("This browser-only world starts no command process.");
          },
        },
        binDir: join(dataDir, "bin"),
      },
      conversations: async (options) => {
        ask = options.ask;
        const composed = await startConversations({ ...options, log: (line) => logs.push(line) });
        ready.resolve(composed);
        return composed;
      },
    });
    if (!started.ok) throw new Error(started.reason);
    run = started.run;
    held = await ready.promise;
    await expect.poll(() => run?.state().contact).toBe("in-reach");
    return held;
  }
  try {
    await listen();
    const { link } = pairing.invite({ kind: "work", at: `127.0.0.1:${port}` });
    await home.settled();
    const joined = await joinHome({
      text: link,
      dataDir,
      io: { say: () => {}, ask: async () => "yes" },
      device: { name: "Work computer", user: { name: "builder", uid: 502 } },
      timeoutMs: 2_000,
    });
    if (!joined.ok) throw new Error(`${joined.reason}: ${logs.join("\n")}`);
    for (const task of ["t1", "t2", "t3", "t4", "t5", "t6", "t7"]) records.ensure(task);
    for (const task of ["t1", "t2", "t3", "t4", "t5", "t6", "t7"]) {
      seedTask(home.tasks, {
        id: task,
        title: "Read the project page",
        status: "interrupted",
        sessionFile: join(records.folders(task).root, "session.jsonl"),
        deviceId: joined.grant.deviceId,
      });
      home.tasks.starts.setQueued(task, "unqueue-task", { actor: "host" });
    }
    await start();
  } catch (error) {
    await stop();
    await home.quit();
    await api.close();
    answering.mockRestore();
    probes.mockRestore();
    pairing.dispose();
    registrations.mockRestore();
    vi.unstubAllEnvs();
    throw error;
  }
  return {
    home,
    kept,
    attempts,
    replies,
    receiptReads,
    logs,
    start,
    stop,
    async receipt(task: string, once: string) {
      if (!ask) throw new Error("Normal work startup did not provide its home connection.");
      const answer = await ask("inf:work:browser-slot-queued", [{ task, once }]);
      return workRequests["inf:work:browser-slot-queued"].response.parse(answer).queued;
    },
    browser() {
      const browsers = held?.browsers?.browsers;
      if (!browsers) throw new Error("Normal work startup did not create its browser owner.");
      return browsers;
    },
    holdReceipt() {
      const gate = deferred<void>();
      receiptRead = gate.promise;
      releaseReceipt = () => gate.resolve();
    },
    releaseReceipt() {
      releaseReceipt?.();
      receiptRead = undefined;
    },
    holdAcknowledgement() {
      const gate = deferred<void>();
      acknowledgement = gate.promise;
      release = () => gate.resolve();
    },
    releaseAcknowledgement() {
      release?.();
      acknowledgement = undefined;
    },
    tick() {
      const index = registrations.mock.calls.findLastIndex(
        ([name]) => name === "browser-notifications",
      );
      const clock = registrations.mock.contexts[index];
      if (!(clock instanceof Ticker))
        throw new Error("The owner registered no browser retry pass.");
      clock.tick();
    },
    async disconnect() {
      await home.drop();
      await expect.poll(() => run?.state().contact).not.toBe("in-reach");
    },
    async reconnect(nextChanges: readonly string[] = CONTRACT_CHANGES.names) {
      changes = nextChanges;
      await listen();
      await expect.poll(() => run?.state().contact).toBe("in-reach");
    },
    async close() {
      releaseReceipt?.();
      release?.();
      await stop();
      await home.quit();
      await api.close();
      answering.mockRestore();
      probes.mockRestore();
      pairing.dispose();
      registrations.mockRestore();
      vi.unstubAllEnvs();
    },
  };
}

// docs/task-browser.md: ordinary browser notifications survive owner restart and real HomeLink replay.
describe("browser notifications through the work program's normal startup", () => {
  // docs/task-browser.md: unknown receipts keep their place without parking a browser command.
  it("bounds an unanswered receipt and releases the same-task queue without retiring its place", async () => {
    const h = await startupWorld();
    const deadlines: (() => void)[] = [];
    let restoreTimer: (() => void) | undefined;
    try {
      for (const task of ["t1", "t2", "t3", "t4", "t5"])
        await h.browser().forTask(task).navigate({ url: "http://localhost:5173/" });
      const place = h.kept.waiting("t5");
      expect(place).toBeDefined();
      h.holdAcknowledgement();
      h.browser().stopByCaptain("t1");
      await expect.poll(() => h.home.inbox.allFor("t5").length).toBe(1);
      await h.browser().forTask("t7").navigate({ url: "http://localhost:5173/" });
      h.holdReceipt();
      const set = globalThis.setTimeout;
      const timer = vi
        .spyOn(globalThis, "setTimeout")
        .mockImplementation((callback, ms, ...args) => {
          const handle = set(callback, ms, ...args);
          if (ms === TASK_BROWSER_COMMAND_MS)
            deadlines.push(() => {
              clearTimeout(handle);
              if (typeof callback === "function") callback(...args);
            });
          return handle;
        });
      restoreTimer = () => timer.mockRestore();
      const pending = h.browser().forTask("t5").navigate({ url: "http://localhost:5173/" });
      let completed: Awaited<typeof pending> | undefined;
      let failed: unknown;
      void pending.then(
        (answer) => {
          completed = answer;
        },
        (error) => {
          failed = error;
        },
      );
      await expect.poll(() => h.receiptReads.length).toBe(1);
      expect(deadlines).toHaveLength(1);
      deadlines[0]?.();
      timer.mockRestore();
      await flush();
      expect(failed).toBeUndefined();
      expect(completed).toBeDefined();
      const refusal = await pending;
      expect(refusal.text).toContain("in line");
      expect(h.kept.waiting("t5")).toEqual(place);
      expect((await h.browser().forTask("t5").pages()).text).toContain("No browser is open");
      h.releaseReceipt();
      expect(await h.receipt("t5", place?.once ?? "")).toBe(true);
      expect(h.kept.waiting("t5")).toEqual(place);
    } finally {
      restoreTimer?.();
      await h.close();
    }
  });

  // The actual incompatible welcome makes HomeLink reject a pending read, not an abort stand-in.
  it("finishes a refused retry across an incompatible welcome and keeps its named place", async () => {
    const h = await startupWorld();
    try {
      for (const task of ["t1", "t2", "t3", "t4", "t5"])
        await h.browser().forTask(task).navigate({ url: "http://localhost:5173/" });
      const place = h.kept.waiting("t5");
      expect(place).toBeDefined();
      h.holdAcknowledgement();
      h.browser().stopByCaptain("t1");
      await expect.poll(() => h.home.inbox.allFor("t5").length).toBe(1);
      await h.browser().forTask("t7").navigate({ url: "http://localhost:5173/" });
      h.holdReceipt();
      const pending = h.browser().forTask("t5").navigate({ url: "http://localhost:5173/" });
      let completed: Awaited<typeof pending> | undefined;
      let failed: unknown;
      void pending.then(
        (answer) => {
          completed = answer;
        },
        (error) => {
          failed = error;
        },
      );
      await expect.poll(() => h.receiptReads.length).toBe(1);
      await h.disconnect();
      await h.reconnect([]);
      await flush();
      expect(failed).toBeUndefined();
      expect(completed).toBeDefined();
      const refusal = await pending;
      expect(refusal.text).toContain("Try again later");
      expect(h.kept.waiting("t5")).toEqual(place);
      expect((await h.browser().forTask("t5").pages()).text).toContain("No browser is open");
      expect(h.receiptReads).toHaveLength(1);
      expect(h.attempts).toEqual([{ task: "t5", once: place?.once }]);
      h.releaseReceipt();
      h.releaseAcknowledgement();
      await h.disconnect();
      await h.reconnect();
      await expect.poll(() => h.kept.waiting("t5")).toBeUndefined();
      expect(h.home.inbox.allFor("t5")).toHaveLength(1);
    } finally {
      await h.close();
    }
  });

  it("opens free capacity without waiting for an earlier notification receipt", async () => {
    const h = await startupWorld();
    let opening: Promise<unknown> | undefined;
    try {
      for (const task of ["t1", "t2", "t3", "t4", "t5"])
        await h.browser().forTask(task).navigate({ url: "http://localhost:5173/" });
      h.holdAcknowledgement();
      h.browser().stopByCaptain("t1");
      await expect.poll(() => h.home.inbox.allFor("t5").length).toBe(1);
      h.holdReceipt();
      opening = h.browser().forTask("t5").navigate({ url: "http://localhost:5173/" });
      await expect
        .poll(() => h.browser().isOpen("t5") || h.receiptReads.some(({ task }) => task === "t5"))
        .toBe(true);
      expect(h.browser().isOpen("t5")).toBe(true);
      await opening;
    } finally {
      h.releaseReceipt();
      h.releaseAcknowledgement();
      await opening;
      await h.close();
    }
  });

  it("reuses the committed notification name when its owner restarts before acknowledgement", async () => {
    const h = await startupWorld();
    try {
      for (const task of ["t1", "t2", "t3", "t4", "t6", "t5"])
        await h.browser().forTask(task).navigate({ url: "http://localhost:5173/" });
      const first = h.kept.waiting("t6");
      expect(first).toBeDefined();
      h.holdAcknowledgement();
      h.browser().stopByCaptain("t1");
      await expect.poll(() => h.home.inbox.allFor("t6").length).toBe(1);
      expect(h.kept.waiting("t6")).toEqual(first);
      await h.stop();
      h.releaseAcknowledgement();
      await h.start();
      await expect.poll(() => h.kept.waiting("t5")).toBeUndefined();
      expect(h.attempts.map(({ task }) => task)).toEqual(["t6", "t6", "t5"]);
      expect(h.attempts[1]?.once).toBe(first?.once);
      expect(h.home.inbox.allFor("t6").map(({ facts }) => facts)).toEqual([
        { kind: "browser-slot" },
      ]);
      expect(h.home.inbox.allFor("t5").map(({ facts }) => facts)).toEqual([
        { kind: "browser-slot" },
      ]);
      expect(h.kept.waiting("t6")).toBeUndefined();
    } finally {
      await h.close();
    }
  });

  it("retries a failed durable inbox write on its existing ticker without another browser action", async () => {
    const h = await startupWorld();
    try {
      for (const task of ["t1", "t2", "t3", "t4"])
        await h.browser().forTask(task).navigate({ url: "http://localhost:5173/" });
      const refusal = await h.browser().forTask("t5").navigate({ url: "http://localhost:5173/" });
      const place = h.kept.waiting("t5");
      expect(refusal.text).toContain("in line");
      expect(refusal.text).toContain("woken");
      expect(place).toBeDefined();
      const idleAt = Date.now();
      h.home.tasks.turns.markIdle("t5", { at: idleAt });
      h.home.db.exec(`
        CREATE TEMP TRIGGER reject_browser_notification BEFORE INSERT ON inbox_once
        WHEN NEW.once_key LIKE 'browser-slot:%'
        BEGIN SELECT RAISE(ABORT, 'The notification could not be saved.'); END;
      `);
      h.browser().stopByCaptain("t1");
      await expect
        .poll(() => h.logs.some((line) => line.includes("slot was not queued by the home")))
        .toBe(true);
      expect(h.home.inbox.allFor("t5")).toEqual([]);
      expect(h.kept.waiting("t5")).toEqual(place);
      expect(h.home.tasks.get("t5")?.idleSince).toBe(idleAt);
      h.home.db.exec("DROP TRIGGER reject_browser_notification");
      h.tick();
      expect(await h.receipt("t5", place?.once ?? "")).toBe(true);
      expect(h.home.inbox.allFor("t5")).toHaveLength(1);
      expect(h.attempts).toEqual([
        { task: "t5", once: place?.once },
        { task: "t5", once: place?.once },
      ]);
      await expect.poll(() => h.kept.waiting("t5")).toBeUndefined();
      expect(h.home.tasks.get("t5")?.idleSince).toBeNull();
    } finally {
      await h.close();
    }
  });

  it("keeps a notified retry behind the next waiter when the original acknowledgement is delayed", async () => {
    const h = await startupWorld();
    try {
      for (const task of ["t1", "t2", "t3", "t4", "t5", "t6"])
        await h.browser().forTask(task).navigate({ url: "http://localhost:5173/" });
      const first = h.kept.waiting("t5");
      const next = h.kept.waiting("t6");
      h.holdAcknowledgement();
      h.browser().stopByCaptain("t1");
      await expect.poll(() => h.home.inbox.allFor("t5").length).toBe(1);
      expect(h.kept.waiting("t5")).toEqual(first);
      const newcomer = await h.browser().forTask("t7").navigate({ url: "http://localhost:5173/" });
      expect(newcomer.text).toContain("Opened");
      const refusal = await h.browser().forTask("t5").navigate({ url: "http://localhost:5173/" });
      expect(refusal.text).toContain("in line");
      const again = h.kept.waiting("t5");
      expect(again).toBeDefined();
      expect(again?.once).not.toBe(first?.once);
      expect(again?.since).toBeGreaterThan(h.kept.waiting("t6")?.since ?? Infinity);
      h.releaseAcknowledgement();
      h.browser().stopByCaptain("t2");
      await expect.poll(() => h.kept.waiting("t6")).toBeUndefined();
      expect(h.kept.waiting("t5")).toEqual(again);
      h.browser().stopByCaptain("t3");
      await expect.poll(() => h.kept.waiting("t5")).toBeUndefined();
      const firstRows = h.home.inbox.allFor("t5");
      const nextRows = h.home.inbox.allFor("t6");
      expect(firstRows).toHaveLength(2);
      expect(nextRows).toHaveLength(1);
      expect(firstRows[0]?.id).toBeLessThan(nextRows[0]?.id ?? -1);
      expect(nextRows[0]?.id).toBeLessThan(firstRows[1]?.id ?? -1);
      expect(h.attempts).toEqual([
        { task: "t5", once: first?.once },
        { task: "t6", once: next?.once },
        { task: "t5", once: again?.once },
      ]);
    } finally {
      await h.close();
    }
  });

  it("does not pass on a stop whose wake committed before the departing owner's acknowledgement", async () => {
    const h = await startupWorld();
    try {
      for (const task of ["t1", "t2", "t3", "t4", "t5", "t6"])
        await h.browser().forTask(task).navigate({ url: "http://localhost:5173/" });
      const next = h.kept.waiting("t6");
      if (!next) throw new Error("The next waiter has no saved place.");
      h.holdAcknowledgement();
      h.browser().stopByCaptain("t1");
      await expect.poll(() => h.home.inbox.allFor("t5").length).toBe(1);
      h.browser().closeTask("t5");
      await expect
        .poll(() => h.logs.some((line) => line.includes("slot did not reach the home")))
        .toBe(true);
      h.releaseAcknowledgement();
      h.tick();
      expect(await h.receipt("t6", next.once)).toBe(false);
      expect(h.home.inbox.allFor("t5")).toHaveLength(1);
      expect(h.kept.waiting("t5")).toBeUndefined();
      expect(h.kept.waiting("t6")).toEqual(next);
      h.browser().stopByCaptain("t2");
      await expect.poll(() => h.home.inbox.allFor("t6").length).toBe(1);
      expect(h.attempts.map(({ task }) => task)).toEqual(["t5", "t6"]);
    } finally {
      await h.close();
    }
  });

  it.each([false, true])(
    "keeps durable FIFO after the oldest write fails with restart=%s",
    async (restart) => {
      const h = await startupWorld();
      try {
        for (const task of ["t1", "t2", "t3", "t4", "t5", "t6"])
          await h.browser().forTask(task).navigate({ url: "http://localhost:5173/" });
        const first = h.kept.waiting("t5");
        const next = h.kept.waiting("t6");
        if (!first || !next) throw new Error("Both waiters need saved places.");
        if (restart) await h.stop();
        h.home.db.exec(`
        CREATE TEMP TRIGGER reject_oldest_notification BEFORE INSERT ON inbox_once
        WHEN NEW.ref = 't5' AND NEW.once_key LIKE 'browser-slot:%'
        BEGIN SELECT RAISE(ABORT, 'The oldest notification could not be saved.'); END;
      `);
        if (restart) await h.start();
        else {
          h.browser().stopByCaptain("t1");
          h.browser().stopByCaptain("t2");
        }
        await expect
          .poll(() => h.logs.some((line) => line.includes("slot was not queued by the home")))
          .toBe(true);
        expect(await h.receipt("t6", next.once)).toBe(false);
        expect(h.kept.waiting("t5")).toEqual(first);
        expect(h.kept.waiting("t6")).toEqual(next);
        expect(h.attempts.every(({ task }) => task === "t5")).toBe(true);
        h.home.db.exec("DROP TRIGGER reject_oldest_notification");
        h.tick();
        await expect.poll(() => h.kept.waiting("t6")).toBeUndefined();
        const oldRows = h.home.inbox.allFor("t5");
        const nextRows = h.home.inbox.allFor("t6");
        expect(oldRows).toHaveLength(1);
        expect(nextRows).toHaveLength(1);
        expect(oldRows[0]?.id).toBeLessThan(nextRows[0]?.id ?? -1);
        expect(h.attempts.at(-2)).toEqual({ task: "t5", once: first.once });
        expect(h.attempts.at(-1)).toEqual({ task: "t6", once: next.once });
      } finally {
        await h.close();
      }
    },
  );

  it("does not replay a departed task's unsent wake and passes the free opportunity to the next task", async () => {
    const h = await startupWorld();
    try {
      for (const task of ["t1", "t2", "t3", "t4", "t5", "t6"])
        await h.browser().forTask(task).navigate({ url: "http://localhost:5173/" });
      await h.disconnect();
      h.browser().stopByCaptain("t1");
      h.browser().closeTask("t5");
      await h.reconnect();
      await expect.poll(() => h.home.inbox.allFor("t6").length).toBe(1);
      expect(h.attempts.map(({ task }) => task)).toEqual(["t6"]);
      expect(h.home.inbox.allFor("t5")).toEqual([]);
      expect(h.kept.waiting("t5")).toBeUndefined();
      expect(h.home.inbox.allFor("t6").map(({ facts }) => facts)).toEqual([
        { kind: "browser-slot" },
      ]);
    } finally {
      await h.close();
    }
  });
});
