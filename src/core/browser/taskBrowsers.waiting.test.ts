import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { flush, harness } from "../../../tests/helpers/taskBrowserStandIn";
import { keptPagesIn } from "./keptPages";
import type { ProjectServer } from "./projectServer";
import { SLOT_HOLD_MS } from "./slotLine";
import { TASK_BROWSER_IDLE_MS } from "./taskBrowsers";

/**
 * The wait list behind a refused open (docs/task-browser.md, "Waiting for a
 * free browser"). Intent: the captain's ask that the refusal's promise be
 * true - a refused task waits in line, first come, and is woken when a
 * browser frees, with the slot held for it for 5 minutes.
 */

const URL = "http://localhost:5173/";

const serve = async (folder: string): Promise<ProjectServer> => ({
  folder,
  origin: "http://127.0.0.1:41000",
  close: () => {},
});

const PAGE = { folder: "/project", path: "index.html" };

type Harness = ReturnType<typeof harness>;

const open = (h: Harness, task: string) => h.browsers.forTask(task).navigate({ url: URL });

/** Four tasks' browsers open, the most one computer runs. */
async function full(options: Parameters<typeof harness>[0] = {}) {
  const h = harness({ session: "run-1", serve, ...options });
  for (const task of ["t1", "t2", "t3", "t4"]) await open(h, task);
  return h;
}

const stop = (h: Harness, task: string) => h.browsers.forTask(task).close();

/** The tasks woken, in the order they were. */
const woken = (h: Harness) => h.slots.map((wake) => wake.taskId);

describe("a refused open waits in line", () => {
  it("is told it is in line, and is woken once, by name, when a browser stops", async () => {
    const now = 1_000_000;
    const h = await full({ now: () => now });
    const refusal = await open(h, "t5");
    expect(refusal.refused).toBe("refused");
    expect(refusal.text).toBe(
      "Four task browsers are already open or opening on this computer, the most it runs at once. This task is in line and you will be woken when a browser frees and its turn comes. Do other work or end your turn meanwhile.",
    );
    expect(h.slots).toEqual([]);
    await stop(h, "t1");
    expect(h.slots).toEqual([
      {
        taskId: "t5",
        slot: { held: true, once: "browser-slot:run-1:t5:1", until: now + SLOT_HOLD_MS },
      },
    ]);
    // A second free slot is no news to a task that already holds one.
    await stop(h, "t2");
    expect(woken(h)).toEqual(["t5"]);
    expect(h.browsers.openCount).toBe(2);
  });

  it.each([
    ["the captain's Stop browser", (h: Harness) => void h.browsers.stopByCaptain("t1")],
    ["its task closing", (h: Harness) => h.browsers.closeTask("t1")],
    ["half an hour unused", (h: Harness) => h.fire(TASK_BROWSER_IDLE_MS)],
  ])("is woken when a browser stops by %s", async (_how, free) => {
    const h = await full();
    await open(h, "t5");
    free(h);
    expect(woken(h)).toEqual(["t5"]);
  });

  it("serves first come first, and asking again keeps the one place", async () => {
    const h = await full();
    await open(h, "t5");
    await open(h, "t6");
    await open(h, "t5");
    await stop(h, "t1");
    expect(woken(h)).toEqual(["t5"]);
    await stop(h, "t2");
    expect(woken(h)).toEqual(["t5", "t6"]);
    await stop(h, "t3");
    expect(woken(h)).toEqual(["t5", "t6"]);
  });

  it("holds the freed slot against a newer task, which waits behind", async () => {
    const h = await full();
    await open(h, "t5");
    await stop(h, "t1");
    const newer = await open(h, "t7");
    expect(newer.refused).toBe("refused");
    expect(newer.text).toContain(
      "No task browser is free for this task on this computer: it runs four at once, and what is free is held for tasks ahead in line. This task is in line",
    );
    expect(h.browsers.openCount).toBe(3);
    expect((await open(h, "t5")).text).toContain("Opened");
    // t5 left the line as it opened: the next free slot is t7's alone.
    await stop(h, "t2");
    expect(woken(h)).toEqual(["t5", "t7"]);
    await stop(h, "t3");
    expect(woken(h)).toEqual(["t5", "t7"]);
  });

  it("passes an unused hold to the next task after 5 minutes, and a late open joins at the end", async () => {
    const h = await full();
    await open(h, "t5");
    await open(h, "t6");
    await stop(h, "t1");
    expect(SLOT_HOLD_MS).toBe(5 * 60_000);
    h.fire(SLOT_HOLD_MS);
    expect(woken(h)).toEqual(["t5", "t6"]);
    expect((await open(h, "t5")).refused).toBe("refused");
    h.fire(SLOT_HOLD_MS);
    expect(woken(h)).toEqual(["t5", "t6", "t5"]);
    expect(h.slots[2]?.slot.once).not.toBe(h.slots[0]?.slot.once);
  });

  it("drops a task that closes, waiting or holding, and the next has its turn", async () => {
    const h = await full();
    for (const task of ["t5", "t6", "t7"]) await open(h, task);
    h.browsers.closeTask("t5");
    await stop(h, "t1");
    expect(woken(h)).toEqual(["t6"]);
    h.browsers.closeTask("t6");
    expect(woken(h)).toEqual(["t6", "t7"]);
    expect(h.browsers.isWaiting("t6")).toBe(false);
  });

  it("holds no slot for a task as its own close stops its browser", async () => {
    const h = await full();
    await open(h, "t5");
    await stop(h, "t1");
    // The captain opens t5's page in the slot held for it: t5 keeps its place meanwhile.
    expect((await h.browsers.openPage("t5", PAGE)).ok).toBe(true);
    expect(h.browsers.isWaiting("t5")).toBe(true);
    await open(h, "t8");
    h.browsers.closeTask("t5", { gone: true });
    expect(woken(h)).toEqual(["t5", "t8"]);
  });

  it("drops a task whose browser the captain opens again, and wakes it no more", async () => {
    const h = await full();
    // t9 had a browser, lost it, and was refused a new one.
    await stop(h, "t4");
    await open(h, "t9");
    await stop(h, "t9");
    await open(h, "t4");
    await open(h, "t9");
    await open(h, "t6");
    await stop(h, "t1");
    expect(woken(h)).toEqual(["t9"]);
    expect(await h.browsers.reopen("t9")).toEqual({ ok: true });
    expect(h.browsers.isWaiting("t9")).toBe(false);
    await stop(h, "t2");
    expect(woken(h)).toEqual(["t9", "t6"]);
  });

  it("lets the captain's own open take a held slot, and the held task keeps first place", async () => {
    const h = await full();
    await open(h, "t5");
    await open(h, "t6");
    await stop(h, "t1");
    expect((await h.browsers.openPage("t9", PAGE)).ok).toBe(true);
    expect(h.browsers.openCount).toBe(4);
    expect((await open(h, "t5")).text).toContain("Four task browsers are already open");
    await stop(h, "t2");
    expect(woken(h)).toEqual(["t5", "t5"]);
    expect((await open(h, "t5")).text).toContain("Opened");
  });

  it("still refuses the captain once four browsers are open", async () => {
    const h = await full();
    expect(await h.browsers.openPage("t9", PAGE)).toEqual({
      ok: false,
      text: "Four task browsers are already open or opening on this computer. Stop one, then press the button again.",
    });
  });

  it("never runs more than four when opens arrive together", async () => {
    const h = harness();
    for (const task of ["t1", "t2", "t3"]) await open(h, task);
    const answers = await Promise.all([open(h, "t4"), open(h, "t5"), open(h, "t6")]);
    expect(h.browsers.openCount).toBe(4);
    expect(answers.map((answer) => answer.refused)).toEqual([undefined, "refused", "refused"]);
  });

  // The captain's ask to keep the limit of 4: an open still on its way fills its slot.
  it("counts the captain's open still starting against a crewmate's open beside it", async () => {
    let serving = () => {};
    const slow = new Promise<void>((resolve) => {
      serving = resolve;
    });
    const h = harness({
      session: "run-1",
      serve: async (folder) => {
        await slow;
        return serve(folder);
      },
    });
    for (const task of ["t1", "t2", "t3"]) await open(h, task);
    const captains = h.browsers.openPage("t9", PAGE);
    const crewmates = await open(h, "t4");
    expect(crewmates.text).toContain("Four task browsers are already open or opening");
    expect(h.browsers.isWaiting("t4")).toBe(true);
    serving();
    expect((await captains).ok).toBe(true);
    expect(h.browsers.openCount).toBe(4);
  });

  it("gives back the slot of a captain's open whose files could not be served", async () => {
    const h = harness({
      serve: async () => {
        throw new Error("No port is free.");
      },
    });
    for (const task of ["t1", "t2", "t3"]) await open(h, task);
    expect((await h.browsers.openPage("t9", PAGE)).ok).toBe(false);
    expect((await open(h, "t4")).text).toContain("Opened");
  });

  // The captain's ask that a held slot last 5 minutes: past it, the unread wake's words are untrue.
  it.each([
    ["its 5 minutes run out", async (h: Harness) => h.fire(SLOT_HOLD_MS)],
    ["the captain's own open takes it", async (h: Harness) => h.browsers.openPage("t9", PAGE)],
    ["its task closes", async (h: Harness) => h.browsers.closeTask("t5")],
    ["its own browser opens", async (h: Harness) => open(h, "t5")],
  ])("ends the wake that offered a held slot once %s", async (_how, over) => {
    const h = await full();
    await open(h, "t5");
    await stop(h, "t1");
    expect(h.slotsEnded).toEqual([]);
    await over(h);
    expect(h.slotsEnded).toEqual([{ taskId: "t5", once: "browser-slot:run-1:t5:1" }]);
  });

  // The captain's ask that a task that closes leave the list.
  it("takes no slot and no place for an open its task's close overtook", async () => {
    let listed: Promise<readonly string[]> = Promise.resolve([]);
    const h = await full({ privateSites: () => listed });
    let answerList = () => {};
    listed = new Promise((resolve) => {
      answerList = () => resolve([]);
    });
    const pending = open(h, "t5");
    await flush();
    h.browsers.closeTask("t5");
    answerList();
    expect((await pending).text).toBe("This task closed, so no browser opens for it.");
    expect(h.browsers.isWaiting("t5")).toBe(false);
    await stop(h, "t1");
    expect(h.slots).toEqual([]);
    expect((await open(h, "t6")).text).toContain("Opened");
  });

  // The captain's ask that the list be durable: a refusal promises no wake it could lose.
  it("promises no wake when the place cannot be saved", async () => {
    const blocked = join(scratchDir("infinitary-browser-line-"), "a-file");
    writeFileSync(blocked, "");
    const h = await full({ keptPages: keptPagesIn((task) => join(blocked, task)) });
    expect((await open(h, "t5")).text).toBe(
      "Four task browsers are already open or opening on this computer, the most it runs at once. This task could not be put in line, because its place could not be saved, so no wake will come. Try again later, or carry on without it.",
    );
    expect(h.browsers.isWaiting("t5")).toBe(false);
    await stop(h, "t1");
    expect(h.slots).toEqual([]);
  });

  // The captain's ask that a task that opens leave the list, on a disk that refuses for a while.
  it("never reads back a place it could not remove, and removes it once the disk takes it", async () => {
    const folders = scratchDir("infinitary-browser-line-");
    const real = keptPagesIn((task) => join(folders, task));
    let broken = false;
    const h = await full({
      keptPages: {
        ...real,
        setWaiting: (task, since) => !broken && real.setWaiting(task, since),
      },
    });
    await open(h, "t5");
    await open(h, "t6");
    await stop(h, "t1");
    broken = true;
    await open(h, "t5");
    expect(h.browsers.isWaiting("t5")).toBe(false);
    expect(real.waiting("t5")).toEqual(expect.any(Number));
    h.browsers.resumeWaiting(["t5"]);
    expect(h.browsers.isWaiting("t5")).toBe(false);
    broken = false;
    await stop(h, "t2");
    expect(real.waiting("t5")).toBeUndefined();
    expect(woken(h)).toEqual(["t5", "t6"]);
  });

  it("keeps both places when two tasks join at once", async () => {
    const folders = scratchDir("infinitary-browser-line-");
    const kept = keptPagesIn((task) => join(folders, task));
    const h = await full({ keptPages: kept, now: () => 1_000 });
    await Promise.all([open(h, "t5"), open(h, "t6")]);
    expect([kept.waiting("t5"), kept.waiting("t6")]).toEqual([1_000, 1_001]);
    await stop(h, "t1");
    await stop(h, "t2");
    expect(woken(h)).toEqual(["t5", "t6"]);
  });
});

describe('the wait list after a restart (docs/task-browser.md, "After a restart")', () => {
  it("wakes every waiting task in line order, holding a slot for the first four", async () => {
    const folders = scratchDir("infinitary-browser-line-");
    const kept = keptPagesIn((task) => join(folders, task));
    let now = 0;
    const before = await full({ keptPages: kept, now: () => (now += 10) });
    // t9 had a browser the captain stopped, so its file keeps that page beside its place.
    await stop(before, "t4");
    await open(before, "t9");
    before.browsers.stopByCaptain("t9");
    await open(before, "t4");
    const waiting = ["t9", "t5", "t6", "t7", "t8", "t10"];
    for (const task of waiting) await open(before, task);
    before.browsers.closeAll();
    // The quit stops four browsers and holds no slot for anyone on the way.
    expect(before.slots).toEqual([]);
    expect(JSON.parse(readFileSync(join(folders, "t9", "browser.json"), "utf8"))).toMatchObject({
      fact: { state: "stopped" },
      waiting: { since: expect.any(Number) },
    });

    const after = harness({ keptPages: kept, session: "run-2" });
    after.browsers.resumeWaiting(["t1", "t10", "t8", "t7", "t6", "t5", "t9"]);
    expect(after.slots.map((wake) => [wake.taskId, wake.slot.held])).toEqual([
      ["t9", true],
      ["t5", true],
      ["t6", true],
      ["t7", true],
      ["t8", false],
      ["t10", false],
    ]);
    expect((await open(after, "t1")).refused).toBe("refused");
    after.fire(SLOT_HOLD_MS);
    expect(woken(after).slice(6)).toEqual(["t8", "t10", "t1"]);
  });

  // `browser-slot-wake.md`: a wake an older home was never sent costs its task nothing.
  it("owes a keeps-place wake no home took to the next one that takes it", async () => {
    const folders = scratchDir("infinitary-browser-line-");
    const kept = keptPagesIn((task) => join(folders, task));
    kept.setWaiting("t5", 1);
    kept.setWaiting("t6", 2);
    const h = harness({ keptPages: kept, session: "run-2", max: 1 });
    h.browsers.resumeWaiting(["t5", "t6"]);
    const refused = h.slots.find((wake) => wake.taskId === "t6");
    if (!refused) throw new Error("t6 was never told it keeps its place");
    h.browsers.slotUnheard("t6", refused.slot);
    h.browsers.resumeWaiting(["t5", "t6"]);
    h.browsers.resumeWaiting(["t5", "t6"]);
    expect(h.slots.map((wake) => [wake.taskId, wake.slot.held])).toEqual([
      ["t5", true],
      ["t6", false],
      ["t6", false],
    ]);
  });
});

// The captain's ask that the list be kept in the smallest existing store, which
// also keeps each task's stopped page (docs/task-browser.md, "Waiting for a free browser").
describe("a browser.json that cannot be read", () => {
  it.each([
    ["cut short", '{"fact":{"state":"stopped"'],
    ["written in a shape this version does not know", '{"fact":{"state":"later"},"saved":[]}'],
  ])("is left byte for byte when it is %s, and takes no place", async (_how, bytes) => {
    const folders = scratchDir("infinitary-browser-line-");
    const file = join(folders, "t5", "browser.json");
    mkdirSync(join(folders, "t5"));
    writeFileSync(file, bytes);
    const kept = keptPagesIn((task) => join(folders, task));
    const h = await full({ keptPages: kept });
    expect((await open(h, "t5")).text).toContain("its place could not be saved");
    expect(kept.setWaiting("t5", undefined)).toBe(false);
    kept.remove("t5");
    kept.write("t5", {
      fact: {
        state: "stopped",
        site: "localhost:5173",
        url: URL,
        stopped: "gone",
        at: 1,
        session: "run-1",
        generation: 1,
      },
    });
    expect(readFileSync(file, "utf8")).toBe(bytes);
  });
});
