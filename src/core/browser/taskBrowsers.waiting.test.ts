import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { deferred } from "../../../tests/helpers/deferred";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { flush, harness } from "../../../tests/helpers/taskBrowserStandIn";
import { keptPagesIn } from "./keptPages";

// docs/task-browser.md: FIFO notifications do not reserve browser capacity.
const URL = "http://localhost:5173/";
const open = (h: ReturnType<typeof harness>, task: string) =>
  h.browsers.forTask(task).navigate({ url: URL });
async function full(options: Parameters<typeof harness>[0] = {}) {
  const h = harness({ session: "run-1", ...options });
  for (const id of ["t1", "t2", "t3", "t4"]) await open(h, id);
  return h;
}
const woken = (h: ReturnType<typeof harness>) => h.slots.map((wake) => wake.taskId);

describe("the notification-only browser wait list (docs/task-browser.md)", () => {
  it("keeps duplicate asks in one FIFO place and sends one named wake per stopped browser", async () => {
    const h = await full();
    const refused = await open(h, "t5");
    expect(refused).toMatchObject({ refused: "refused" });
    expect(refused.text).toContain("This task is in line");
    await open(h, "t5");
    await open(h, "t6");
    await open(h, "t5");
    expect(h.slots).toEqual([]);
    await h.browsers.forTask("t1").close();
    expect(woken(h)).toEqual(["t5"]);
    expect(h.slots[0]?.slot.once).toEqual(expect.any(String));
    expect(h.slots[0]?.slot.once).not.toBe("");
    h.browsers.reconsiderWaiting();
    expect(woken(h)).toEqual(["t5"]);
    await h.browsers.forTask("t2").close();
    expect(woken(h)).toEqual(["t5", "t6"]);
  });

  it("does not reserve a freed slot and a refused notified task rejoins at the end", async () => {
    const h = await full();
    await open(h, "t5");
    await open(h, "t6");
    await h.browsers.forTask("t1").close();
    expect((await open(h, "newcomer")).refused).toBeUndefined();
    expect((await open(h, "t5")).refused).toBe("refused");
    await h.browsers.forTask("t2").close();
    expect(woken(h)).toEqual(["t5", "t6"]);
    await h.browsers.forTask("t3").close();
    expect(woken(h)).toEqual(["t5", "t6", "t5"]);
  });

  it("removes a closed waiting task before another browser stops", async () => {
    const h = await full();
    await open(h, "t5");
    await open(h, "t6");
    h.browsers.closeTask("t5");
    await h.browsers.forTask("t1").close();
    expect(woken(h)).toEqual(["t6"]);
    expect(h.browsers.isWaiting("t5")).toBe(false);
  });

  it("keeps simultaneous joins in order and never opens a fifth browser", async () => {
    const h = await full();
    const results = await Promise.all([open(h, "t5"), open(h, "t6")]);
    expect(results.map((result) => result.refused)).toEqual(["refused", "refused"]);
    await h.browsers.forTask("t1").close();
    await h.browsers.forTask("t2").close();
    expect(woken(h)).toEqual(["t5", "t6"]);
    expect(["t1", "t2", "t3", "t4"].filter((id) => h.browsers.isOpen(id))).toHaveLength(2);
  });

  it("shares the fourth place between a captain's pending project page and a crewmate without eviction", async () => {
    const entered = deferred<void>();
    const served = deferred<void>();
    const h = harness({
      serve: async (folder) => {
        entered.resolve();
        await served.promise;
        return { folder, origin: "http://127.0.0.1:41000", close: () => {} };
      },
    });
    const original = ["t1", "t2", "t3"];
    for (const id of original) await open(h, id);
    const pages = [...h.pages];
    const captain = h.browsers.openPage("captain-page", {
      folder: "/project",
      path: "index.html",
    });
    await entered.promise;
    const competing = await open(h, "t4");
    served.resolve();
    const opened = await captain;
    expect(competing.refused).toBe("refused");
    expect(opened.ok).toBe(true);
    expect(h.pages).toHaveLength(original.length + 1);
    expect(original.map((id) => h.browsers.isOpen(id))).toEqual([true, true, true]);
    expect(pages.map((page) => page.closed)).toEqual([false, false, false]);
    h.browsers.closeAll();
  });

  it("counts browsers still opening against the unchanged limit", async () => {
    let release = () => {};
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = harness({ opening: () => waiting });
    const opens = ["t1", "t2", "t3", "t4", "t5"].map((id) => open(h, id));
    release();
    const results = await Promise.all(opens);
    expect(results.filter((result) => !result.refused)).toHaveLength(4);
    expect(["t1", "t2", "t3", "t4", "t5"].filter((id) => h.browsers.isOpen(id))).toHaveLength(4);
  });

  it("restores all persisted waiters in FIFO order and forgets delivered places", async () => {
    const folder = scratchDir("infinitary-notification-line-");
    const kept = keptPagesIn((id) => join(folder, id));
    const h = await full({ keptPages: kept });
    for (const id of ["t5", "t6", "t7", "t8", "t9"]) await open(h, id);
    h.browsers.closeAll();
    const restarted = harness({ keptPages: kept, session: "run-2" });
    restarted.browsers.resumeWaiting(["t9", "t7", "t5", "t8", "t6"]);
    await flush();
    expect(woken(restarted)).toEqual(["t5", "t6", "t7", "t8", "t9"]);
    restarted.browsers.resumeWaiting(["t5", "t6", "t7", "t8", "t9"]);
    expect(restarted.slots).toHaveLength(5);
    expect(kept.waiting("t5")).toBeUndefined();
  });

  it("removes an already-listed task when it opens before its notification can be sent", async () => {
    const folder = scratchDir("infinitary-listed-open-");
    const kept = keptPagesIn((id) => join(folder, id));
    let reachable = true;
    const h = await full({ keptPages: kept, slotWakes: () => reachable });
    await open(h, "t5");
    reachable = false;
    await h.browsers.forTask("t1").close();
    expect(h.browsers.isWaiting("t5")).toBe(true);
    expect(kept.waiting("t5")).toBeDefined();
    expect((await open(h, "t5")).refused).toBeUndefined();
    expect(h.browsers.isWaiting("t5")).toBe(false);
    expect(kept.waiting("t5")).toBeUndefined();
    reachable = true;
    await h.browsers.forTask("t2").close();
    expect(h.slots).toEqual([]);
    h.browsers.closeAll();
    const restarted = harness({ keptPages: kept });
    restarted.browsers.resumeWaiting(["t5"]);
    expect(restarted.slots).toEqual([]);
    restarted.browsers.closeAll();
  });

  it("does not promise a wake when the place cannot be saved", async () => {
    const folder = scratchDir("infinitary-unsaved-line-");
    writeFileSync(join(folder, "t5"), "not a directory");
    const h = await full({ keptPages: keptPagesIn((id) => join(folder, id)) });
    const result = await open(h, "t5");
    expect(result.refused).toBe("refused");
    expect(result.text).toContain("could not be put in line");
    await h.browsers.forTask("t1").close();
    expect(h.slots).toEqual([]);
  });
});
