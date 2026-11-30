import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { PROTOCOL_VERSION } from "@shared/ipc";
import type { TaskBrowserFact } from "@shared/taskBrowser";
import { afterEach, describe, expect, it, vi } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { FakePage, flush } from "../../../tests/helpers/taskBrowserStandIn";
import { computerUnder } from "../../../tests/helpers/workComputerLine";
import { keptPagesIn } from "../browser/keptPages";
import { SLOT_HOLD_MS } from "../browser/slotLine";
import type { PageUnanswered } from "../browser/taskBrowsers";
import { PlacedBrowsers } from "../placed/placedBrowsers";
import { ComputerBrowsers } from "./browsers";

const opened: ComputerBrowsers[] = [];

afterEach(() => {
  for (const browsers of opened.splice(0)) browsers.closeAll();
});

/** A computer's browsers as `startConversations` opens them; no page opens and no command runs here. */
async function computerBrowsers(folders: string, heldTasks: () => readonly string[]) {
  const dir = scratchDir("infinitary-computer-browsers-");
  const browsers = await ComputerBrowsers.open({
    host: {
      open: async () => {
        throw new Error("No page opens on this computer here.");
      },
    },
    // Never started: no command reaches this channel here.
    spawner: {
      spawn: () => {
        throw new Error("No command runs on this computer here.");
      },
    },
    binDir: join(dir, "bin"),
    version: "9.9.9-test",
    keysDir: join(dir, "task-channel"),
    evidenceDir: (task) => join(folders, task, "evidence"),
    taskFolder: (task) => join(folders, task),
    heldTasks,
    tell: async () => undefined,
    ask: async () => undefined,
    log: () => undefined,
  });
  opened.push(browsers);
  return browsers;
}

// INF-5474's plan, piece 1: Try it opens a page again after the computer
// that runs its task restarts, so the home must hear that page then.
describe('a work computer after its restart (docs/task-browser.md, "After a restart")', () => {
  it("tells the home the page kept with a task it holds, though no browser spoke since the restart", async () => {
    const folders = scratchDir("infinitary-held-tasks-");
    // What the quit before the restart kept with the task.
    keptPagesIn((task) => join(folders, task)).write("t1", {
      fact: {
        state: "stopped",
        site: "localhost:5173",
        url: "http://localhost:5173/settings",
        stopped: "gone",
        quit: true,
        at: 1,
        session: "run-1",
        generation: 1,
      },
    });
    const browsers = await computerBrowsers(folders, () => ["t1", "t2"]);
    expect(await browsers.answer("inf:task-browser:facts", [])).toEqual({
      facts: [
        {
          task: "t1",
          fact: expect.objectContaining({
            state: "stopped",
            url: "http://localhost:5173/settings",
            quit: true,
          }),
          // A page this computer serves with no saved start: the home's emit_card says so.
          unstarted: true,
        },
      ],
    });
  });
});

// INF-5474's plan, piece 1, point 8: the kept page, the check and the wake
// live on the computer that runs the task, and reach the home. Here a real
// ComputerBrowsers answers a real PlacedBrowsers, with stand-in pages there.
describe('a work computer\'s kept page and outage, heard at the home (docs/task-browser.md, "On another computer")', () => {
  it("reopens the page after that computer restarts, and tells the home of the outage under one name", async () => {
    const folders = scratchDir("infinitary-work-computer-");
    const pages: FakePage[] = [];
    const told: { task: string; unanswered: PageUnanswered }[] = [];
    let computer: ComputerBrowsers | undefined;
    let inReach: ((contact: { contact: "in-reach"; deviceId: string }) => void) | undefined;
    const home = new PlacedBrowsers({
      devices: {
        ask: async (_device, channel, args) => computer?.answer(channel, args),
        onWorkDevice: (listener) => {
          inReach = listener as typeof inReach;
          return () => {};
        },
        version: () => ({
          contract: PROTOCOL_VERSION,
          takesWork: true,
          changes: ["page-unanswered"],
        }),
      },
      deviceOf: () => "work",
      nameOf: () => "Work computer",
      note: () => {},
      onChange: () => {},
      onReturned: () => {},
      onUnanswered: (task, unanswered) => told.push({ task, unanswered }),
      log: () => {},
    });
    const start = async () => {
      const dir = scratchDir("infinitary-work-run-");
      computer = await ComputerBrowsers.open({
        host: {
          open: async (input) => {
            const page = new FakePage(input);
            pages.push(page);
            return page;
          },
        },
        spawner: {
          spawn: () => {
            throw new Error("No command runs on this computer here.");
          },
        },
        binDir: join(dir, "bin"),
        version: "9.9.9-test",
        keysDir: join(dir, "task-channel"),
        evidenceDir: (task) => join(folders, task, "evidence"),
        taskFolder: (task) => join(folders, task),
        heldTasks: () => ["t1"],
        // What reaches the home: each fact as it changes, and each event once.
        tell: async (channel, args) => {
          if (channel !== "inf:work:browser") return;
          const [{ task, fact }] = args as [{ task: string; fact: TaskBrowserFact | null }];
          home.heardFact("work", task, fact);
        },
        ask: async (channel, args) => {
          if (channel !== "inf:work:browser-event") return;
          const [{ task, event }] = args as [
            { task: string; event: Parameters<PlacedBrowsers["heardEvent"]>[2] },
          ];
          home.heardEvent("work", task, event);
        },
        homeChanges: () => ["page-unanswered"],
        log: () => {},
      });
      opened.push(computer);
      return computer;
    };
    // The task's build answers on this computer while its crewmate opens the page.
    const site = createServer((_request, response) => response.end("<title>Build</title>"));
    await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(site.address() as AddressInfo).port}/settings`;
    const first = await start();
    await first.browsers.forTask("t1").navigate({ url });
    // That computer quits for an update, and the build goes with it.
    first.closeAll();
    await new Promise<void>((resolve) => site.close(() => resolve()));
    await start();
    inReach?.({ contact: "in-reach", deviceId: "work" });
    await flush();
    expect(home.fact("t1")).toMatchObject({ state: "stopped", url, quit: true });
    // The captain's Try it: the reopen order reaches that computer and opens the page there.
    expect(await home.reopen("t1")).toEqual({ ok: true });
    expect(pages.at(-1)?.effects).toContain(`load ${url}`);
    for (let i = 0; i < 20 && told.length === 0; i += 1) await flush();
    expect(told).toEqual([
      { task: "t1", unanswered: expect.objectContaining({ url, once: expect.any(String) }) },
    ]);
    expect(home.fact("t1")).toMatchObject({ state: "open", unanswered: true });
    // The captain looks again while it is still down: the same outage, the same name.
    const unwatch = home.watch("t1", () => undefined);
    for (let i = 0; i < 20 && told.length < 2; i += 1) await flush();
    unwatch();
    // A second check ran and reached the home, still under the outage's one name.
    expect(told).toHaveLength(2);
    expect(new Set(told.map((entry) => entry.unanswered.once)).size).toBe(1);
  });
});

// The captain's ask that each computer keep its own wait list and wake a waiting task
// (docs/task-browser.md, "Waiting for a free browser"; `browser-slot-wake.md`).
describe('a work computer\'s wait list, woken from the home (docs/task-browser.md, "On another computer")', () => {
  it("sends the wake to a home that wakes it, and again after that computer restarts", async () => {
    const folders = scratchDir("infinitary-work-line-");
    const listed = () => ["browser-slot-wake"];
    const first = await computerUnder(folders, listed);
    for (const task of ["t1", "t2", "t3", "t4"]) await first.open(task);
    expect((await first.open("t5")).text).toContain("This task is in line and you will be woken");
    await first.computer.browsers.forTask("t1").close();
    await flush();
    const offer = {
      task: "t5",
      // No reading of this computer's clock crosses: the home's may differ.
      slot: { held: true, once: expect.stringContaining(":t5:") },
    };
    expect(first.woken).toEqual([offer]);
    first.computer.closeAll();

    const second = await computerUnder(folders, listed);
    second.computer.homeReached();
    second.computer.homeReached();
    await flush();
    expect(second.woken).toEqual([offer]);
    // The line is read back once: a later welcome only moves on what is held here.
    expect(second.reads.heldTasks).toBe(1);
    expect(second.woken[0]?.slot.once).not.toBe(first.woken[0]?.slot.once);
  });

  // The captain's ask that a woken task's slot be held 5 minutes: a task
  // never sent its wake has had no such 5 minutes to open in.
  it("keeps the turn of a task whose slot freed while the home was away, past 5 minutes, then wakes it once", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const h = await computerUnder(scratchDir("infinitary-work-line-"), () => [
        "browser-slot-wake",
      ]);
      h.computer.homeReached();
      for (const task of ["t1", "t2", "t3", "t4"]) await h.open(task);
      await h.open("t5");
      h.away.down = true;
      await h.computer.browsers.forTask("t1").close();
      await vi.advanceTimersByTimeAsync(SLOT_HOLD_MS * 2);
      expect(h.computer.browsers.isWaiting("t5")).toBe(true);
      expect((await h.open("t6")).text).toContain("held for tasks ahead in line");
      h.reach();
      h.computer.homeReached();
      h.computer.homeReached();
      await vi.advanceTimersByTimeAsync(0);
      expect(h.woken).toEqual([
        { task: "t5", slot: { held: true, once: expect.stringContaining(":t5:") } },
      ]);
      expect(h.ended).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  // The captain's ask that a hold last 5 minutes, while its wake still waits on the home.
  it("withdraws a wake still waiting on the home once its hold ends, and says that it ended", async () => {
    const h = await computerUnder(scratchDir("infinitary-work-line-"), () => ["browser-slot-wake"]);
    for (const task of ["t1", "t2", "t3", "t4"]) await h.open(task);
    await h.open("t5");
    h.away.held = true;
    await h.computer.browsers.forTask("t1").close();
    await flush();
    h.computer.browsers.closeTask("t5");
    h.reach();
    await flush();
    expect(h.woken).toEqual([]);
    expect(h.ended).toEqual([{ task: "t5", once: expect.stringContaining(":t5:") }]);
  });

  // `browser-slot-wake.md`: the home that answers a held request may be an older one.
  it("sends neither slot event to a home that came back without the change", async () => {
    let listed = ["browser-slot-wake"];
    const h = await computerUnder(scratchDir("infinitary-work-line-"), () => listed);
    for (const task of ["t1", "t2", "t3", "t4"]) await h.open(task);
    await h.open("t5");
    h.away.held = true;
    await h.computer.browsers.forTask("t1").close();
    await flush();
    h.computer.browsers.closeTask("t5");
    listed = ["page-unanswered"];
    h.reach();
    await flush();
    expect(h.sent.filter((kind) => kind.startsWith("slot"))).toEqual([]);
  });

  it("keeps an accepted but unread first wake ahead of a slot freed under an older welcome", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      let listed = ["browser-slot-wake"];
      const h = await computerUnder(scratchDir("infinitary-work-line-"), () => listed);
      h.computer.homeReached();
      for (const task of ["t1", "t2", "t3", "t4"]) await h.open(task);
      await h.open("t5");
      await h.open("t6");
      h.away.held = true;
      await h.computer.browsers.forTask("t1").close();
      const first = h.written.find(({ task, event }) => task === "t5" && event.kind === "slot");
      if (first?.event.kind !== "slot") throw new Error("No first wake was written.");
      await vi.advanceTimersByTimeAsync(SLOT_HOLD_MS / 5);
      listed = [];
      h.reach();
      await vi.advanceTimersByTimeAsync(0);
      await h.computer.browsers.forTask("t2").close();
      h.computer.homeReached();
      expect(h.woken).toEqual([]);
      await vi.advanceTimersByTimeAsync(SLOT_HOLD_MS / 5);
      listed = ["browser-slot-wake"];
      h.reach();
      await vi.advanceTimersByTimeAsync(0);
      h.computer.homeReached();
      await vi.advanceTimersByTimeAsync(0);
      const held = h.woken.filter(({ slot }) => slot.held);
      expect(held.map(({ task }) => task)).toEqual(["t5", "t6"]);
      expect(held[0]?.slot.once).toBe(first.event.once);
      expect(
        h.written.filter(({ task, event }) => task === "t5" && event.kind === "slot"),
      ).toHaveLength(1);
      await vi.advanceTimersByTimeAsync((SLOT_HOLD_MS * 3) / 5);
      expect(h.ended.filter(({ task }) => task === "t5")).toEqual([
        { task: "t5", once: first.event.once },
      ]);
      expect(h.ended.some(({ once }) => once === held[1]?.slot.once)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  // The approved five-minute hold ends before replay, even when its timer has not run.
  it("rejects an elapsed held wake before reconnect delivery even when its timer has not fired", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const h = await computerUnder(scratchDir("infinitary-work-line-"), () => [
        "browser-slot-wake",
      ]);
      h.computer.homeReached();
      for (const task of ["t1", "t2", "t3", "t4"]) await h.open(task);
      await h.open("t5");
      await h.open("t6");
      h.away.held = true;
      await h.computer.browsers.forTask("t1").close();
      const first = h.written.find(({ task, event }) => task === "t5" && event.kind === "slot");
      if (first?.event.kind !== "slot") throw new Error("No first wake was written.");
      vi.setSystemTime(Date.now() + SLOT_HOLD_MS);
      h.reach();
      await vi.advanceTimersByTimeAsync(0);
      expect(h.woken).toEqual([]);
      h.computer.homeReached();
      await vi.advanceTimersByTimeAsync(0);
      expect(h.woken.filter(({ slot }) => slot.held).map(({ task }) => task)).toEqual(["t6"]);
      expect(h.ended).toEqual([{ task: "t5", once: first.event.once }]);
      expect(
        h.written.filter(({ task, event }) => task === "t5" && event.kind === "slot"),
      ).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a pending slot-ended notice through an older welcome", async () => {
    let listed = ["browser-slot-wake"];
    const h = await computerUnder(scratchDir("infinitary-work-line-"), () => listed);
    for (const task of ["t1", "t2", "t3", "t4"]) await h.open(task);
    await h.open("t5");
    h.away.held = true;
    await h.computer.browsers.forTask("t1").close();
    const first = h.written.find(({ task, event }) => task === "t5" && event.kind === "slot");
    if (first?.event.kind !== "slot") throw new Error("No first wake was written.");
    h.computer.browsers.closeTask("t5");
    listed = [];
    h.reach();
    await flush();
    expect(h.woken).toEqual([]);
    expect(h.ended).toEqual([]);
    listed = ["browser-slot-wake"];
    h.reach();
    await flush();
    expect(h.woken).toEqual([]);
    expect(h.ended).toEqual([{ task: "t5", once: first.event.once }]);
  });

  it("promises no wake under a home that does not list it, and sends none", async () => {
    const older = await computerUnder(scratchDir("infinitary-work-line-"), () => [
      "page-unanswered",
    ]);
    for (const task of ["t1", "t2", "t3", "t4"]) await older.open(task);
    expect((await older.open("t5")).text).toBe(
      "Four task browsers are already open or opening on this computer, the most it runs at once. Try again later, or carry on without it.",
    );
    await older.computer.browsers.forTask("t1").close();
    await flush();
    expect(older.woken).toEqual([]);
  });
});
