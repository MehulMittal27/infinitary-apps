import { join } from "node:path";
import { workRequests } from "@shared/work";
import { afterEach } from "vitest";
import type { BrowserSlot } from "../../src/core/browser/taskBrowsers";
import { ComputerBrowsers } from "../../src/core/helper/browsers";
import { PlacedBrowsers } from "../../src/core/placed/placedBrowsers";
import { scratchDir } from "./scratchDirs";
import { FakePage } from "./taskBrowserStandIn";

const opened: ComputerBrowsers[] = [];
afterEach(() => {
  for (const computer of opened.splice(0)) computer.closeAll();
});

/** Real browser owners exchange schema-checked events; pages and the connection are controlled. */
export async function computerUnder(
  folders: string,
  changes: () => readonly string[] | null,
  onSlot?: (task: string, slot: BrowserSlot) => boolean,
) {
  const woken: { task: string; slot: BrowserSlot }[] = [];
  const away: { down: boolean; waiting: (() => void)[] } = { down: false, waiting: [] };
  const reads = { heldTasks: 0 };
  const home = new PlacedBrowsers({
    devices: {
      ask: async () => undefined,
      onWorkDevice: () => () => {},
      version: () => undefined,
    },
    deviceOf: () => "work",
    nameOf: () => "Work computer",
    note: () => {},
    onChange: () => {},
    onReturned: () => {},
    onSlot: (task, slot) => {
      const queued = onSlot?.(task, slot) ?? true;
      if (queued) woken.push({ task, slot });
      return queued;
    },
    log: () => {},
  });
  async function start() {
    const dir = scratchDir("infinitary-work-run-");
    const computer = await ComputerBrowsers.open({
      host: { open: async (input) => new FakePage(input) },
      spawner: {
        spawn: () => {
          throw new Error("No command runs in this fixture.");
        },
      },
      binDir: join(dir, "bin"),
      version: "9.9.9-test",
      keysDir: join(dir, "task-channel"),
      evidenceDir: (task) => join(folders, task, "evidence"),
      taskFolder: (task) => join(folders, task),
      heldTasks: () => {
        reads.heldTasks++;
        return ["t1", "t2", "t3", "t4", "t5", "t6"];
      },
      tell: async () => undefined,
      ask: async (channel, args, signal, sends) => {
        if (channel !== "inf:work:browser-event") return;
        const [{ task, event }] = workRequests["inf:work:browser-event"].request.parse(args);
        while (!signal?.aborted && (away.down || sends?.() === "wait")) {
          await new Promise<void>((resolve) => {
            away.waiting.push(resolve);
          });
        }
        if (signal?.aborted || sends?.() === false)
          throw new Error("The home did not take the event.");
        home.heardEvent("work", task, event);
      },
      homeChanges: changes,
      log: () => {},
    });
    opened.push(computer);
    return computer;
  }
  let computer = await start();
  return {
    get computer() {
      return computer;
    },
    restart: async () => {
      computer.closeAll();
      computer = await start();
    },
    open: (task: string) =>
      computer.browsers.forTask(task).navigate({ url: "http://localhost:5173/" }),
    woken,
    away,
    reads,
    reach: () => {
      away.down = false;
      for (const resume of away.waiting.splice(0)) resume();
    },
  };
}
