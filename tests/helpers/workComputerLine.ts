import { join } from "node:path";
import { workRequests } from "@shared/work";
import { afterEach } from "vitest";
import type { BrowserSlot } from "../../src/core/browser/taskBrowsers";
import { WorkRequestAbortedError } from "../../src/core/devices/homeLink";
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
      if (woken.some((wake) => wake.task === task && wake.slot.once === slot.once)) return true;
      const queued = onSlot?.(task, slot) ?? true;
      if (queued) woken.push({ task, slot });
      return queued;
    },
    onSlotQueued: (task, once) =>
      woken.some((wake) => wake.task === task && wake.slot.once === once),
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
        while (!signal?.aborted && (away.down || sends?.() === "wait")) {
          await new Promise<void>((resolve, reject) => {
            const resume = () => {
              signal?.removeEventListener("abort", abort);
              resolve();
            };
            const abort = () => {
              away.waiting = away.waiting.filter((waiting) => waiting !== resume);
              reject(new WorkRequestAbortedError(false, signal?.reason));
            };
            away.waiting.push(resume);
            signal?.addEventListener("abort", abort, { once: true });
          });
        }
        if (signal?.aborted || sends?.() === false)
          throw new WorkRequestAbortedError(false, "The home did not take the event.");
        if (channel === "inf:work:browser-slot-queued") {
          const [{ task, once }] = workRequests[channel].request.parse(args);
          return { queued: home.slotQueued(task, once) };
        }
        if (channel !== "inf:work:browser-event") return;
        const [{ task, event }] = workRequests[channel].request.parse(args);
        home.heardEvent("work", task, event);
        return event.kind === "slot"
          ? { ok: true, queued: home.slotQueued(task, event.once) }
          : { ok: true };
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
