import { browserCommand } from "../browser/commandWords";

/** The refusal of an open with no slot for it; `inLine` promises the wake only where one comes. */
export function noSlotWords(facts: {
  /** The most browsers the computer runs at once, as a word. */
  count: string;
  computer: string;
  why: "full" | "held";
  inLine: boolean;
}): string {
  const taken =
    facts.why === "full"
      ? `${facts.count} task browsers are already open on ${facts.computer}, the most it runs at once.`
      : `No task browser is free for this task on ${facts.computer}: it runs ${facts.count.toLowerCase()} at once, and what is free is held for tasks ahead in line.`;
  return facts.inLine
    ? `${taken} This task is in line and you will be woken when a browser frees and its turn comes. Do other work or end your turn meanwhile.`
    : `${taken} Try again later, or carry on without it.`;
}

/**
 * A waiting task's turn for a browser, in its crewmate's words
 * (docs/task-browser.md, "Waiting for a free browser"). Served only to the
 * crewmate, so it stays English.
 */
export function browserSlotWords(facts: { held: boolean }): string {
  return facts.held
    ? `A task browser slot is held for this task for 5 minutes from when this was sent, on the computer your task runs on. If you still need a page, open it now with ${browserCommand("open <url>")}. After those 5 minutes the slot goes to the next task in line, and a later open that is refused joins the line at its end.`
    : `Infinitary restarted, which closed every task browser. This task keeps its place in line for a browser, and you will be woken again when a slot is held for it. Do other work or end your turn meanwhile.`;
}
