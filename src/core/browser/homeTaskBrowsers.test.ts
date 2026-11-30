import { canOpenAgain } from "@shared/taskBrowser";
import { afterEach, describe, expect, it } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { flush, harness } from "../../../tests/helpers/taskBrowserStandIn";
import type { AxiChannel } from "../axi/channel";
import { renderWakeInput } from "../orchestrator/wakes";
import { HomeBrowsers, PlacedBrowsers } from "../placed/placedBrowsers";
import { browserSlotWords } from "../prompts/browserSlot";
import type { TaskRecord } from "../storage/taskRecordTypes";
import type { TaskChange } from "../tasks/taskWriter";
import { openTaskChannel } from "./homeTaskBrowsers";
import type { PrivateSites } from "./privateSites";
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

/** Holds what awaits `wait` from `hold()` on, until `release()`. */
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
    expect(slots.map((wake) => wake.taskId)).toEqual(["t6"]);
  });

  // The captain's ask that each computer keep its own wait list: a task that moved waits there.
  it("leaves this computer's line when it moves to another, and the next has its slot", async () => {
    const { browsers, status, moved, change, slots } = await wired();
    for (const id of ["t1", "t2", "t3", "t4", "t5", "t6"]) {
      status.set(id, "active");
      await browsers.forTask(id).navigate({ url: "http://localhost:5173/" });
    }
    browsers.stopByCaptain("t1");
    expect(slots.map((wake) => wake.taskId)).toEqual(["t5"]);
    moved.set("t5", "work");
    change("t5");
    expect(browsers.isWaiting("t5")).toBe(false);
    expect(slots.map((wake) => wake.taskId)).toEqual(["t5", "t6"]);
    expect(slots[1]?.slot.held).toBe(true);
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

// The captain's ask that each computer keep its own wait list: only the computer
// that holds a slot can say whether it still does.
describe("input leaving this Mac for a task's model", () => {
  it("is left as sent for a task on another computer, and checked here for one of this Mac's", async () => {
    const there = new PlacedBrowsers({
      devices: {
        ask: async () => undefined,
        onWorkDevice: () => () => {},
        version: () => undefined,
      },
      deviceOf: (taskId) => (taskId === "t-there" ? "work" : undefined),
      nameOf: () => "Work computer",
      note: () => {},
      onChange: () => {},
      onReturned: () => {},
      log: () => {},
    });
    const home = new HomeBrowsers(harness().browsers, there, {} as PrivateSites);
    const worker = harness();
    for (const task of ["t1", "t2", "t3", "t4", "t-there"])
      await worker.browsers.forTask(task).navigate({ url: "http://localhost:5173/" });
    await worker.browsers.forTask("t1").close();
    const slot = worker.slots[0]?.slot;
    if (!slot) throw new Error("The work computer did not offer a browser.");
    const held = renderWakeInput({
      facts: { kind: "browser-slot", held: slot.held, offer: slot.once },
    });
    expect(home.currentInput("t-there", held)).toBe(held);
    expect(home.currentInput("t-here", held).text).toContain(
      browserSlotWords({ held: false, ended: true }),
    );
  });
});
