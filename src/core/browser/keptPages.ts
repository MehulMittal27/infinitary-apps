import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TaskBrowserFact, taskBrowserFactSchema } from "@shared/taskBrowser";
import { z } from "zod";

/**
 * The page a task's stopped browser was on, kept with the task
 * (docs/task-browser.md, "After a restart"): one owner-only file in the
 * task's own folder on the computer that runs its browser, beside its
 * registered stops, so a restart still reads the browser as stopped and
 * Open again, or a card's Try it, can start it again. It holds the stopped
 * fact - the address, bare when the captain signed in - and the project
 * folder its page served, if any, and the signed-in sites the task may use,
 * by entry id, so its next browser keeps them after a restart
 * (docs/task-browser.md, "Signed-in sites"). It also holds the task's
 * place in this computer's wait list for a browser, which a task keeps with
 * or without a stopped page (docs/task-browser.md, "Waiting for a free
 * browser"). The task's close removes both.
 */

export const KEPT_PAGE_FILE_NAME = "browser.json";

type StoppedFact = Extract<TaskBrowserFact, { state: "stopped" }>;

const stoppedFactSchema = taskBrowserFactSchema.options[1];

const keptFileSchema = z.object({
  fact: stoppedFactSchema.optional(),
  /** The project folder its page served, so Open again serves it afresh. */
  served: z
    .object({
      folder: z.string().min(1),
      origin: z.string().min(1),
      captains: z.literal(true).optional(),
    })
    .optional(),
  /** The signed-in sites the task may use: site to entry id. */
  saved: z.record(z.string().min(1), z.string().min(1)).optional(),
  /** Its place in line for a browser: the earliest `since` is first. */
  waiting: z.object({ since: z.number(), once: z.string().min(1).optional() }).optional(),
});

type KeptFile = z.infer<typeof keptFileSchema>;

export type KeptPage = {
  fact: StoppedFact;
  served?: KeptFile["served"];
  saved?: Record<string, string>;
};

export type BrowserWait = { since: number; once: string };

/** Where each task's stopped page and place in line are kept; a task with no folder keeps neither. */
export type KeptPages = {
  read: (taskId: string) => KeptPage | undefined;
  write: (taskId: string, page: KeptPage) => void;
  /** The stopped page goes; a place in line stays. */
  remove: (taskId: string) => void;
  waiting: (taskId: string) => BrowserWait | undefined;
  /**
   * The stopped page stays; false means the disk did not take the change.
   */
  setWaiting: (taskId: string, place: BrowserWait | undefined) => boolean;
};

export function keptPagesIn(folderOf: (taskId: string) => string | undefined): KeptPages {
  /** What the task's file keeps; "unreadable" for a file there that could not be read whole. */
  const load = (taskId: string): KeptFile | "unreadable" => {
    const folder = folderOf(taskId);
    if (!folder) return {};
    try {
      const text = readFileSync(join(folder, KEPT_PAGE_FILE_NAME), "utf8");
      const parsed = keptFileSchema.safeParse(JSON.parse(text));
      return parsed.success ? parsed.data : "unreadable";
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? {} : "unreadable";
    }
  };
  const readable = (taskId: string): KeptFile => {
    const file = load(taskId);
    return file === "unreadable" ? {} : file;
  };
  /** The file whole, or no file once it would keep nothing; false when the disk did not take it. */
  const save = (taskId: string, file: KeptFile): boolean => {
    const folder = folderOf(taskId);
    // With no folder nothing is kept: only a place that had to be is lost.
    if (!folder) return !file.waiting;
    try {
      const path = join(folder, KEPT_PAGE_FILE_NAME);
      if (!file.fact && !file.waiting) {
        rmSync(path, { force: true });
        return true;
      }
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      const next = `${path}.next`;
      writeFileSync(next, `${JSON.stringify(file)}\n`, { mode: 0o600 });
      chmodSync(next, 0o600);
      renameSync(next, path);
      return true;
    } catch (error) {
      // After a restart the task then reads as it was kept before: its page or place may be old.
      console.warn(
        `[task-browser] could not keep a task's browser file: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  };
  /**
   * Changes one part of the file and keeps the rest. A file that could not be
   * read is left as it is: writing one part would lose whatever else it holds.
   */
  const change = (taskId: string, next: (file: KeptFile) => KeptFile): boolean => {
    const file = load(taskId);
    if (file !== "unreadable") return save(taskId, next(file));
    console.warn("[task-browser] left a task's unreadable browser file as it is");
    return false;
  };
  return {
    read: (taskId) => {
      const { fact, served, saved } = readable(taskId);
      if (!fact) return undefined;
      return { fact, ...(served ? { served } : {}), ...(saved ? { saved } : {}) };
    },
    write: (taskId, page) => {
      change(taskId, ({ waiting }) => ({ ...page, ...(waiting ? { waiting } : {}) }));
    },
    remove: (taskId) => {
      change(taskId, ({ waiting }) => (waiting ? { waiting } : {}));
    },
    waiting: (taskId) => {
      const waiting = readable(taskId).waiting;
      if (!waiting) return undefined;
      // Older records lack a name; deriving it preserves identity across repeated restores.
      return { ...waiting, once: waiting.once ?? `browser-slot:${taskId}:${waiting.since}` };
    },
    setWaiting: (taskId, waiting) =>
      change(taskId, ({ waiting: _before, ...page }) => ({
        ...page,
        ...(waiting === undefined ? {} : { waiting }),
      })),
  };
}
