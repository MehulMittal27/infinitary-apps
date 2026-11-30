import type { BrowserSlotRange, SessionInput } from "@shared/sessionInput";
import { browserCommand } from "../browser/commandWords";

/** The refusal of an open with no slot for it; only a task that took a place is promised a wake. */
export function noSlotWords(facts: {
  /** The most browsers the computer runs at once, as a word. */
  count: string;
  computer: string;
  why: "full" | "held";
  line: "joined" | "unsaved" | "unwoken";
}): string {
  const taken =
    facts.why === "full"
      ? `${facts.count} task browsers are already open or opening on ${facts.computer}, the most it runs at once.`
      : `No task browser is free for this task on ${facts.computer}: it runs ${facts.count.toLowerCase()} at once, and what is free is held for tasks ahead in line.`;
  if (facts.line === "joined") {
    return `${taken} This task is in line and you will be woken when a browser frees and its turn comes. Do other work or end your turn meanwhile.`;
  }
  const unsaved =
    facts.line === "unsaved"
      ? " This task could not be put in line, because its place could not be saved, so no wake will come."
      : "";
  return `${taken}${unsaved} Try again later, or carry on without it.`;
}

/**
 * A waiting task's turn for a browser, in its crewmate's words
 * (docs/task-browser.md, "Waiting for a free browser"). Served only to the
 * crewmate, so it stays English.
 */
export function browserSlotWords(facts: { held: boolean; ended?: true; offer?: string }): string {
  // Input-read events identify the words, so each offer keeps its name even after it ends.
  const marked = (words: string) =>
    facts.offer === undefined
      ? words
      : `<inf-browser-slot offer="${encodeURIComponent(facts.offer)}">${words}</inf-browser-slot>`;
  if (facts.ended) {
    return marked(
      `An earlier message about a task browser no longer stands, so no slot is held on its word. If you still need a page, open it with ${browserCommand("open <url>")}: it opens if a slot is free for this task, and a refused open says whether this task is in line.`,
    );
  }
  if (!facts.held) {
    return marked(
      `Infinitary restarted, which closed every task browser. This task keeps its place in line for a browser, and you will be woken again when a slot is held for it. Do other work or end your turn meanwhile.`,
    );
  }
  const words = `A task browser slot is held for this task for 5 minutes from when this was sent, on the computer your task runs on. If you still need a page, open it now with ${browserCommand("open <url>")}. After those 5 minutes the slot goes to the next task in line, and a later open that is refused joins the line at its end.`;
  return marked(words);
}

/**
 * What is about to reach a model. A held slot's words can wait behind a turn,
 * a preparation or an unreachable computer, so one the task no longer holds is
 * said to be over. Only the computer that holds the slot can tell.
 */
export function currentSlotWords(
  input: SessionInput,
  holds: (offer: string) => boolean,
): SessionInput {
  if (!input.browserSlots?.length) return input;
  let text = "";
  let at = 0;
  const browserSlots: BrowserSlotRange[] = [];
  for (const range of input.browserSlots) {
    if (
      !Number.isSafeInteger(range.start) ||
      !Number.isSafeInteger(range.end) ||
      range.start < at ||
      range.end <= range.start ||
      range.end > input.text.length
    )
      throw new RangeError("The browser-offer ranges do not match the input.");
    text += input.text.slice(at, range.start);
    if (holds(range.offer)) {
      const start = text.length;
      text += input.text.slice(range.start, range.end);
      browserSlots.push({ offer: range.offer, start, end: text.length });
    } else {
      text += browserSlotWords({ held: false, ended: true, offer: range.offer });
    }
    at = range.end;
  }
  text += input.text.slice(at);
  return { text, ...(browserSlots.length ? { browserSlots } : {}) };
}
