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
  for (const browsers of opened.splice(0)) browsers.closeAll();
});

/**
 * A real ComputerBrowsers whose events a real PlacedBrowsers hears, under a home
 * that lists `changes`, with stand-in pages. `hears` passes each wake on, as the
 * home's crew would take it.
 */
export async function computerUnder(
  folders: string,
  changes: () => readonly string[] | null,
  hears: {
    onSlot?: (task: string, slot: BrowserSlot) => void;
    onSlotEnded?: (task: string, once: string) => void;
  } = {},
) {
  const woken: { task: string; slot: BrowserSlot }[] = [];
  const ended: { task: string; once: string }[] = [];
  /**
   * While `held`, a request already asked waits for its answer, as the link
   * keeps it; while `down`, this computer also knows it has no connection.
   */
  const away: { held: boolean; down: boolean; waiting: (() => void)[] } = {
    held: false,
    down: false,
    waiting: [],
  };
  /** Each time the tasks held here were read from disk. */
  const reads = { heldTasks: 0 };
  /** Each event sent, as the home read it off the wire. */
  const sent: string[] = [];
  const written: { task: string; event: Parameters<PlacedBrowsers["heardEvent"]>[2] }[] = [];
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
      woken.push({ task, slot });
      hears.onSlot?.(task, slot);
    },
    onSlotEnded: (task, once) => {
      ended.push({ task, once });
      hears.onSlotEnded?.(task, once);
    },
    log: () => {},
  });
  const dir = scratchDir("infinitary-work-run-");
  const computer = await ComputerBrowsers.open({
    host: { open: async (input) => new FakePage(input) },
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
    heldTasks: () => {
      reads.heldTasks += 1;
      return ["t1", "t2", "t3", "t4", "t5"];
    },
    homeConnected: () => !away.down,
    tell: async () => undefined,
    // As HomeLink.ask does: held while the home is away, checked again at the send, withdrawable.
    ask: async (channel, args, signal, sends, onSend) => {
      if (channel !== "inf:work:browser-event") return;
      const [{ task, event }] = workRequests["inf:work:browser-event"].request.parse(args);
      let accepted = false;
      const write = () => {
        if (accepted) return;
        accepted = true;
        written.push({ task, event });
        onSend?.(true);
      };
      // Waiting for the home's answer does not keep an accepted write on this computer.
      const disposition = sends?.();
      if (!away.down && disposition !== false && disposition !== "wait") write();
      while (!signal?.aborted && (away.held || away.down || sends?.() === "wait")) {
        await new Promise<void>((resolve) => {
          const finish = () => {
            const index = away.waiting.indexOf(finish);
            if (index !== -1) away.waiting.splice(index, 1);
            signal?.removeEventListener("abort", finish);
            resolve();
          };
          away.waiting.push(finish);
          signal?.addEventListener("abort", finish, { once: true });
        });
      }
      if (signal?.aborted || sends?.() === false) {
        if (!accepted) onSend?.(false);
        throw new Error(signal?.aborted ? "withdrawn" : "not taken");
      }
      write();
      sent.push(event.kind);
      home.heardEvent("work", task, event);
    },
    homeChanges: changes,
    log: () => {},
  });
  opened.push(computer);
  const open = (task: string) =>
    computer.browsers.forTask(task).navigate({ url: "http://localhost:5173/" });
  const reach = () => {
    away.held = false;
    away.down = false;
    for (const waiting of away.waiting.splice(0)) waiting();
  };
  return { computer, open, woken, ended, away, reach, sent, written, reads };
}
