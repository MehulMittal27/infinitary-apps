import { join } from "node:path";
import { canOpenAgain } from "@shared/taskBrowser";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fakeCrewmate, setup } from "../../../tests/helpers/crewHarness";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { flush, harness } from "../../../tests/helpers/taskBrowserStandIn";
import type { AxiChannel } from "../axi/channel";
import type { TaskRecord } from "../storage/taskRecordTypes";
import { seedTask } from "../tasks/seedTask";
import type { TaskChange } from "../tasks/taskWriter";
import { openTaskChannel } from "./homeTaskBrowsers";
import { keptPagesIn } from "./keptPages";
import { TASK_BROWSER_IDLE_MS } from "./taskBrowsers";

/**
 * A task's close reaches its browser through the task channel's watch of the
 * task board (docs/task-browser.md: Open again is "refused ... once the task
 * has closed"). Intent: INF-3307's audit row 12, a browser stopped before its
 * task closes could still be opened again after the close.
 */
const channels: AxiChannel[] = [];

afterEach(() => {
  for (const channel of channels.splice(0)) channel.close();
});

async function wired(options: Parameters<typeof harness>[0] & { commands?: boolean } = {}) {
  const h = harness(options);
  const status = new Map<string, TaskRecord["status"]>();
  /** The computer each moved task is on now. */
  const moved = new Map<string, string>();
  let listener: ((change: TaskChange) => void) | undefined;
  const channel = await openTaskChannel({
    // With no task command process the browsers alone hear the close.
    host: {
      app: { version: "0" } as never,
      ...(options.commands
        ? {
            axiProcess: {
              spawn: () => {
                throw new Error("No command runs here.");
              },
            },
          }
        : {}),
    },
    paths: { taskChannelDir: options.commands ? scratchDir("infinitary-task-channel-") : "" },
    axiBinDir: "",
    tasks: {
      get: (id) =>
        status.has(id)
          ? ({ id, status: status.get(id), deviceId: moved.get(id) ?? null } as TaskRecord)
          : undefined,
      onChange: (next) => {
        listener = next;
        return () => undefined;
      },
    },
    jobs: { answering: () => undefined },
    browsers: h.browsers,
  });
  const change = (id: string) =>
    listener?.({ seq: 1, taskIds: [id], events: [], removed: [], reset: false });
  const close = (id: string, to: "done" | "dropped") => {
    status.set(id, to);
    change(id);
  };
  if (channel) channels.push(channel);
  return { ...h, channel, status, moved, change, close };
}

/** Explicit completion boundaries exercise in-flight closure without a fake clock. */
function gate() {
  let held: Promise<void> = Promise.resolve();
  let open = () => {};
  return {
    wait: () => held,
    hold: () => {
      held = new Promise<void>((resolve) => {
        open = resolve;
      });
    },
    release: () => open(),
  };
}

const APP = { url: "http://localhost:5173/" };
const serve = async (folder: string) => ({
  folder,
  origin: "http://127.0.0.1:41000",
  close: () => {},
});
const PAGE = { folder: "/project", path: "index.html" };

describe("a closed task's browser", () => {
  // docs/task-browser.md: departure fences the source without publishing a younger wake inside its task change.
  it.each(["close", "remove", "move"] as const)(
    "publishes a real task %s before the next browser wake ends idle",
    async (departure) => {
      const home = setup(fakeCrewmate());
      const h = harness({
        max: 1,
        onSlot: (task, slot) => home.supervisor.cardActions.browserSlot(task, slot),
      });
      const channel = await openTaskChannel({
        host: {
          app: { version: "0" } as never,
          axiProcess: {
            spawn: () => {
              throw new Error("No command runs here.");
            },
          },
        },
        paths: { taskChannelDir: scratchDir("infinitary-browser-publication-") },
        axiBinDir: "",
        tasks: home.tasks,
        jobs: { answering: () => undefined },
        browsers: h.browsers,
      });
      const seen: number[] = [];
      const unwatch = home.tasks.onChange(({ seq }) => seen.push(seq));
      try {
        for (const id of ["t1", "t2"]) {
          seedTask(home.tasks, {
            id,
            title: "Read the project page",
            status: "interrupted",
            sessionFile: join(home.paths.crewmatesDir, id, "session.jsonl"),
          });
          home.tasks.starts.setQueued(id, "unqueue-task", { actor: "host" });
        }
        await h.browsers.forTask("t1").navigate(APP);
        await h.browsers.forTask("t2").navigate(APP);
        channel?.grant("t1", {});
        home.tasks.turns.markIdle("t2", { at: 1_000 });
        seen.length = 0;
        if (departure === "close")
          home.tasks.close("t1", { status: "done", reason: "settled", actor: "host" });
        else if (departure === "remove") home.tasks.archive.discardFailedSpawn("t1");
        else home.tasks.placement.setDevice("t1", "work");
        expect(channel?.granted("t1")).toBe(false);
        expect(h.browsers.isOpen("t1")).toBe(false);
        expect(seen).toHaveLength(1);
        expect(home.tasks.get("t2")?.idleSince).toBe(1_000);
        await flush();
        expect(home.inbox.allFor("t2").map(({ facts }) => facts)).toEqual([
          { kind: "browser-slot" },
        ]);
        expect(home.tasks.get("t2")?.idleSince).toBeNull();
        expect(seen.length).toBeGreaterThan(1);
        expect(seen.every((seq, index) => index === 0 || seq > (seen[index - 1] ?? seq))).toBe(
          true,
        );
      } finally {
        unwatch();
        channel?.close();
        h.browsers.closeAll();
        await home.supervisor.disposeAll();
        home.db.close();
      }
    },
  );

  // docs/task-browser.md: a departure removes even a saved-only place before startup restores the line.
  it("retires a saved-only wait before restoration and gives a returning task a fresh tail place", async () => {
    const home = setup(fakeCrewmate());
    const folder = scratchDir("infinitary-browser-boot-move-");
    const kept = keptPagesIn((id) => join(folder, id));
    const previous = harness({ keptPages: kept });
    const restarted = harness({ keptPages: kept });
    const retirement = vi.spyOn(restarted.browsers, "closeTask");
    try {
      for (const id of ["t1", "t2", "t3", "t4", "t5", "t6"])
        seedTask(home.tasks, { id, title: "Read the project page", status: "interrupted" });
      for (const id of ["t1", "t2", "t3", "t4", "t5"])
        await previous.browsers.forTask(id).navigate(APP);
      const departed = kept.waiting("t5");
      expect(departed).toBeDefined();
      expect(kept.read("t5")).toBeUndefined();
      previous.browsers.closeAll();
      await openTaskChannel({
        host: { app: { version: "0" } as never },
        paths: { taskChannelDir: "" },
        axiBinDir: "",
        tasks: home.tasks,
        jobs: { answering: () => undefined },
        browsers: restarted.browsers,
      });
      expect(restarted.browsers.isWaiting("t5")).toBe(false);
      home.tasks.placement.setDevice("t5", "work");
      expect(kept.waiting("t5")).toBeUndefined();
      home.tasks.note("t5", "The work continues on its computer.", { actor: "host", news: false });
      expect(retirement.mock.calls.map(([id]) => id)).toEqual(["t5"]);
      const local = ["t1", "t2", "t3", "t4", "t6"];
      restarted.browsers.resumeWaiting(local);
      await flush();
      expect(restarted.slots).toEqual([]);
      for (const id of ["t1", "t2", "t3", "t4"]) await restarted.browsers.forTask(id).navigate(APP);
      await restarted.browsers.forTask("t6").navigate(APP);
      const ahead = kept.waiting("t6");
      expect(ahead).toBeDefined();
      home.tasks.placement.setDevice("t5", null);
      const refused = await restarted.browsers.forTask("t5").navigate(APP);
      expect(refused.refused).toBe("refused");
      const returned = kept.waiting("t5");
      expect(returned).toBeDefined();
      expect(returned?.once).not.toBe(departed?.once);
      expect(returned?.since).toBeGreaterThan(ahead?.since ?? Infinity);
      restarted.browsers.stopByCaptain("t1");
      restarted.browsers.stopByCaptain("t2");
      await flush();
      expect(restarted.slots.map(({ taskId }) => taskId)).toEqual(["t6", "t5"]);
    } finally {
      retirement.mockRestore();
      previous.browsers.closeAll();
      restarted.browsers.closeAll();
      await home.supervisor.disposeAll();
      home.db.close();
    }
  });

  // The per-computer ownership rule retires one source, not each update of the remote record.
  it("retires an owned source once and never cleans up a task that was always remote", async () => {
    const h = await wired({ commands: true, serve });
    const retired = vi.spyOn(h.browsers, "closeTask");
    try {
      h.status.set("project", "active");
      await h.browsers.openPage("project", PAGE);
      h.moved.set("project", "work");
      h.change("project");
      h.change("project");
      h.change("project");
      expect(h.browsers.isOpen("project")).toBe(true);
      expect(retired.mock.calls.map(([id]) => id)).toEqual(["project"]);
      h.status.set("remote", "active");
      h.moved.set("remote", "work");
      h.change("remote");
      h.change("remote");
      expect(retired.mock.calls.map(([id]) => id)).toEqual(["project"]);
      h.moved.delete("project");
      h.change("project");
      h.moved.set("project", "work");
      h.change("project");
      expect(retired.mock.calls.map(([id]) => id)).toEqual(["project", "project"]);
    } finally {
      retired.mockRestore();
      h.browsers.closeAll();
    }
  });
  it("stopped by the captain before the close cannot be opened again", async () => {
    const { browsers, status, close } = await wired();
    status.set("t1", "active");
    await browsers.forTask("t1").navigate({ url: "http://localhost:5173/" });
    browsers.stopByCaptain("t1");
    close("t1", "done");
    const fact = browsers.fact("t1");
    expect(fact).toMatchObject({ state: "stopped", stopped: "task-closed" });
    expect(fact && canOpenAgain(fact)).toBe(false);
    expect(await browsers.reopen("t1")).toMatchObject({ ok: false });
    expect(browsers.isOpen("t1")).toBe(false);
  });

  it("stopped for quiet before a drop cannot be opened again", async () => {
    const { browsers, status, close, fire } = await wired();
    status.set("t2", "active");
    await browsers.forTask("t2").navigate({ url: "http://localhost:5173/" });
    fire(TASK_BROWSER_IDLE_MS);
    expect(browsers.fact("t2")).toMatchObject({ state: "stopped", stopped: "idle" });
    close("t2", "dropped");
    expect(browsers.fact("t2")).toMatchObject({ state: "stopped", stopped: "task-closed" });
    expect(await browsers.reopen("t2")).toMatchObject({ ok: false });
    expect(browsers.isOpen("t2")).toBe(false);
  });

  // The captain's ask that a closed task leave the wait list (docs/task-browser.md, "Waiting for a free browser").
  it("takes a task that never had a browser out of the wait list", async () => {
    const { browsers, status, close, slots } = await wired();
    for (const id of ["t1", "t2", "t3", "t4", "t5", "t6"]) {
      status.set(id, "active");
      await browsers.forTask(id).navigate({ url: "http://localhost:5173/" });
    }
    close("t5", "done");
    expect(browsers.isWaiting("t5")).toBe(false);
    browsers.stopByCaptain("t1");
    await flush();
    expect(slots.map((wake) => wake.taskId)).toEqual(["t6"]);
  });

  // The captain's ask that each computer keep its own wait list: a task that moved waits there.
  it("leaves this computer's line when it moves away, so the next task is notified", async () => {
    const { browsers, status, moved, change, slots } = await wired();
    for (const id of ["t1", "t2", "t3", "t4", "t5", "t6"]) {
      status.set(id, "active");
      await browsers.forTask(id).navigate({ url: "http://localhost:5173/" });
    }
    moved.set("t5", "work");
    change("t5");
    expect(browsers.isWaiting("t5")).toBe(false);
    browsers.stopByCaptain("t1");
    await flush();
    expect(slots.map((wake) => wake.taskId)).toEqual(["t6"]);
  });

  it("revokes the source grant and fences a first open overtaken by a move", async () => {
    const list = gate();
    const h = await wired({
      commands: true,
      privateSites: async () => {
        await list.wait();
        return [];
      },
    });
    for (const id of ["t1", "t2", "t3", "t4", "t5"]) h.status.set(id, "active");
    for (const id of ["t1", "t2", "t3", "t4"]) await h.browsers.forTask(id).navigate(APP);
    h.channel?.grant("t5", {});
    list.hold();
    const pending = h.browsers.forTask("t5").navigate(APP);
    await flush();
    h.moved.set("t5", "work");
    h.change("t5");
    expect(h.channel?.granted("t5")).toBe(false);
    list.release();
    expect((await pending).text).toBe("This task closed, so no browser opens for it.");
    expect(h.browsers.isWaiting("t5")).toBe(false);
    h.browsers.stopByCaptain("t1");
    expect(h.slots).toEqual([]);
  });

  it("fences an opening browser on a move but preserves the captain's project page", async () => {
    const page = gate();
    const h = await wired({ commands: true, serve, opening: page.wait });
    for (const id of ["t1", "t2"]) h.status.set(id, "active");
    h.channel?.grant("t1", {});
    page.hold();
    const pending = h.browsers.forTask("t1").navigate(APP);
    await flush();
    h.moved.set("t1", "work");
    h.change("t1");
    page.release();
    await pending;
    expect(h.browsers.isOpen("t1")).toBe(false);
    expect(h.pages.at(-1)?.closed).toBe(true);
    expect((await h.browsers.openPage("t2", PAGE)).ok).toBe(true);
    h.moved.set("t2", "work");
    h.change("t2");
    expect(h.browsers.isOpen("t2")).toBe(true);
    expect(h.pages.at(-1)?.closed).toBe(false);
  });

  it("still open at the close stops and cannot be opened again", async () => {
    const { browsers, status, close } = await wired();
    status.set("t3", "active");
    await browsers.forTask("t3").navigate({ url: "http://localhost:5173/" });
    close("t3", "done");
    expect(browsers.fact("t3")).toMatchObject({ state: "stopped", stopped: "task-closed" });
    expect(await browsers.reopen("t3")).toMatchObject({ ok: false });
  });

  // The captain's ask that a task that closes leave the list, for a task whose
  // first open has neither a browser nor a place yet.
  it("takes no place for a first open its close overtook, with only its command key to hear it by", async () => {
    const list = gate();
    const h = await wired({
      commands: true,
      privateSites: async () => {
        await list.wait();
        return [];
      },
    });
    for (const id of ["t1", "t2", "t3", "t4", "t5"]) h.status.set(id, "active");
    for (const id of ["t1", "t2", "t3", "t4"]) await h.browsers.forTask(id).navigate(APP);
    h.channel?.grant("t5", {});
    list.hold();
    const pending = h.browsers.forTask("t5").navigate(APP);
    await flush();
    h.close("t5", "done");
    list.release();
    expect((await pending).text).toBe("This task closed, so no browser opens for it.");
    expect(h.browsers.isWaiting("t5")).toBe(false);
    h.browsers.stopByCaptain("t1");
    expect(h.slots).toEqual([]);
  });

  it.each([
    ["the crewmate's open", false],
    ["the captain's Open again", true],
  ])(
    "shows no browser when the close comes while %s starts one, and frees its slot",
    async (_how, again) => {
      const page = gate();
      const h = await wired({ commands: true, max: 1, opening: page.wait });
      h.status.set("t1", "active");
      h.status.set("t2", "active");
      h.channel?.grant("t1", {});
      if (again) {
        await h.browsers.forTask("t1").navigate(APP);
        h.browsers.stopByCaptain("t1");
      }
      page.hold();
      const pending = again ? h.browsers.reopen("t1") : h.browsers.forTask("t1").navigate(APP);
      await flush();
      h.close("t1", "done");
      page.release();
      await pending;
      expect(h.browsers.isOpen("t1")).toBe(false);
      expect(h.pages.at(-1)?.closed).toBe(true);
      expect(h.guards.at(-1)?.closed).toBe(true);
      expect((await h.browsers.forTask("t2").navigate(APP)).text).toContain("Opened");
    },
  );

  // docs/task-browser.md, "A page from the project": its click opens it for a closed task too.
  it.each([
    ["closed already", "done"],
    ["closing while the page starts", "active"],
  ] as const)("still opens the captain's page from the project of a task %s", async (_how, at) => {
    const page = gate();
    const h = await wired({ commands: true, serve, opening: page.wait });
    h.status.set("t7", at);
    if (at === "active") h.channel?.grant("t7", {});
    page.hold();
    const pending = h.browsers.openPage("t7", PAGE);
    await flush();
    h.close("t7", "done");
    page.release();
    expect((await pending).ok).toBe(true);
    expect(h.browsers.isOpen("t7")).toBe(true);
  });
});
