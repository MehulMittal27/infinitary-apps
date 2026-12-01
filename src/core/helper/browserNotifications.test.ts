import { join } from "node:path";
import { HOME_CAPABILITIES, PROTOCOL_VERSION } from "@shared/ipc";
import { workRequests } from "@shared/work";
import { describe, expect, it, vi } from "vitest";
import { claimedPort } from "../../../tests/helpers/claimedPort";
import { fakeCrewmate, setup } from "../../../tests/helpers/crewHarness";
import { deferred } from "../../../tests/helpers/deferred";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { FakePage } from "../../../tests/helpers/taskBrowserStandIn";
import { keptPagesIn } from "../browser/keptPages";
import { type HomeConnection, startConnection } from "../connection/connection";
import { DevicePairing } from "../devices/pairing";
import type { CoreDispatch } from "../dispatcher";
import { CoreEventBus } from "../events";
import { Ticker } from "../orchestrator/ticker";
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
  const home = setup(fakeCrewmate());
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
  let acknowledgement: Promise<void> | undefined;
  let release: (() => void) | undefined;
  let run: HelperRun | undefined;
  let held: Conversations | undefined;
  let connection: HomeConnection | undefined;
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
    log: (line) => logs.push(line),
  });
  const dispatch = (async (channel, args, actor) => {
    if (channel === "inf:app:healthcheck")
      return {
        ok: true,
        version: "9.9.9",
        platform: "test-os",
        protocolVersion: PROTOCOL_VERSION,
        capabilities: [...HOME_CAPABILITIES],
      };
    if (channel !== "inf:work:browser-event" || actor?.kind !== "device")
      throw new Error(`Unexpected browser-world request: ${channel}`);
    const [{ task, event }] = workRequests["inf:work:browser-event"].request.parse(args);
    if (event.kind === "slot") attempts.push({ task, once: event.once });
    sink.heardEvent(actor.deviceId, task, event);
    if (event.kind === "slot") await acknowledgement;
  }) as CoreDispatch;
  async function listen(changes?: readonly string[]) {
    connection = startConnection({
      dispatch,
      events: new CoreEventBus(),
      devices: pairing,
      port,
      name: () => "Home computer",
      ...(changes ? { changes } : {}),
    });
    await connection.settled();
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
    await connection?.settled();
    const joined = await joinHome({
      text: link,
      dataDir,
      io: { say: () => {}, ask: async () => "yes" },
      device: { name: "Work computer", user: { name: "builder", uid: 502 } },
      timeoutMs: 2_000,
    });
    if (!joined.ok) throw new Error(joined.reason);
    for (const task of ["t1", "t2", "t3", "t4", "t5", "t6"]) records.ensure(task);
    for (const task of ["t5", "t6"]) {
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
    await connection?.close();
    pairing.dispose();
    registrations.mockRestore();
    vi.unstubAllEnvs();
    throw error;
  }
  return {
    home,
    kept,
    attempts,
    logs,
    start,
    stop,
    browser() {
      const browsers = held?.browsers?.browsers;
      if (!browsers) throw new Error("Normal work startup did not create its browser owner.");
      return browsers;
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
      await connection?.close();
      connection = undefined;
      await expect.poll(() => run?.state().contact).not.toBe("in-reach");
    },
    reconnect: listen,
    async close() {
      release?.();
      await stop();
      await connection?.close();
      pairing.dispose();
      registrations.mockRestore();
      vi.unstubAllEnvs();
    },
  };
}

// docs/task-browser.md: ordinary browser notifications survive owner restart and real HomeLink replay.
describe("browser notifications through the work program's normal startup", () => {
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
      for (const task of ["t1", "t2", "t3", "t4", "t5"])
        await h.browser().forTask(task).navigate({ url: "http://localhost:5173/" });
      const place = h.kept.waiting("t5");
      h.home.db.exec(`
        CREATE TEMP TRIGGER reject_browser_notification BEFORE INSERT ON inbox_once
        WHEN NEW.once_key LIKE 'browser-slot:%'
        BEGIN SELECT RAISE(ABORT, 'The notification could not be saved.'); END;
      `);
      h.browser().stopByCaptain("t1");
      await expect
        .poll(() => h.logs.some((line) => line.includes("slot did not reach the home")))
        .toBe(true);
      expect(h.home.inbox.allFor("t5")).toEqual([]);
      expect(h.kept.waiting("t5")).toEqual(place);
      h.home.db.exec("DROP TRIGGER reject_browser_notification");
      h.tick();
      await expect.poll(() => h.home.inbox.allFor("t5").length).toBe(1);
      expect(h.attempts).toEqual([
        { task: "t5", once: place?.once },
        { task: "t5", once: place?.once },
      ]);
      await expect.poll(() => h.kept.waiting("t5")).toBeUndefined();
    } finally {
      await h.close();
    }
  });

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
