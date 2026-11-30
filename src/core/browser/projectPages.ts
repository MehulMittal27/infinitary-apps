import { HERE } from "@shared/deviceNames";
import type { TaskBrowserCommandResult, TaskBrowserHandle } from "@shared/taskBrowser";
import { type Browser, type BrowsersCore, loadOwn, NUMBER_WORDS } from "./browserRecord";
import { originKey } from "./destinations";
import { type ProjectServer, serveProjectFolder } from "./projectServer";
import type { ProjectPage } from "./taskBrowserOptions";

export type ProjectPageAnswer =
  | { ok: true; handle: TaskBrowserHandle }
  | Extract<TaskBrowserCommandResult, { ok: false }>;

/** The captain's pages from a task's project, shown in the task's own browser. */
export class ProjectPages {
  constructor(private readonly core: BrowsersCore) {}

  async serve(folder: string): Promise<ProjectServer | undefined> {
    try {
      return await (this.core.options.serve ?? serveProjectFolder)(folder);
    } catch {
      return undefined;
    }
  }

  /**
   * The captain's click on a page from the task's project
   * (docs/task-browser.md, "A page from the project"): the page opens in the
   * task's own browser with him in control. A browser its crewmate has open
   * is taken first, as Take control takes it; with none open - stopped,
   * never opened, or its task closed - a fresh one starts that is his from
   * the start. The project folder is served on a loopback address of its own
   * whose origin the browser registers, and that server closes with it. The
   * answer names the browser, for the view to open on.
   */
  async open(taskId: string, page: ProjectPage): Promise<ProjectPageAnswer> {
    const open = this.core.browsers.get(taskId);
    if (open) {
      const taken = await this.core.takeControl(taskId);
      if (!taken.ok) return taken;
      return this.core.serial(taskId, () => this.load(taskId, open, page));
    }
    const closedSince = this.core.closeFence(taskId);
    return this.core.serial(taskId, async () => {
      if (this.core.browsers.has(taskId)) {
        return { ok: false, text: "This task's browser opened meanwhile; press the button again." };
      }
      const slot = this.core.slots.take(taskId, true);
      if (typeof slot === "string") {
        return {
          ok: false,
          text: `${NUMBER_WORDS[this.core.max] ?? this.core.max} task browsers are already open or opening on ${HERE.this}. Stop one, then press the button again.`,
        };
      }
      const server = await this.serve(page.folder);
      if (!server) {
        slot();
        return { ok: false, text: `${HERE.This} could not serve this project's files.` };
      }
      const browser = await this.core.start(
        taskId,
        `${server.origin}/${page.path}`,
        `you opened ${page.path} from its project in its browser`,
        { captains: true, slot, closedSince },
      );
      if (!browser) {
        server.close();
        return {
          ok: false,
          text: `${HERE.This} could not open a browser for this task right now.`,
        };
      }
      return this.load(taskId, browser, page, server);
    });
  }

  private async load(
    taskId: string,
    browser: Browser,
    page: ProjectPage,
    given?: ProjectServer,
  ): Promise<ProjectPageAnswer> {
    if (this.core.browsers.get(taskId) !== browser || browser.control !== "captain") {
      given?.close();
      return { ok: false, text: "This task's browser stopped before the page opened." };
    }
    let server = given;
    if (!server) {
      if (browser.server?.folder === page.folder) server = browser.server;
      else server = await this.serve(page.folder);
    }
    if (!server) return { ok: false, text: `${HERE.This} could not serve this project's files.` };
    if (browser.server !== server) {
      browser.server?.close();
      browser.server = server;
    }
    browser.origins.add(originKey(new URL(server.origin)));
    const url = `${server.origin}/${page.path}`;
    browser.firstUrl = url;
    const entry = browser.current;
    await loadOwn(entry, entry.page.load(url));
    this.core.options.onChange?.(taskId);
    return { ok: true, handle: { session: this.core.session, generation: browser.generation } };
  }
}
