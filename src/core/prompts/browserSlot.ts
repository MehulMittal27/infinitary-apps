import { browserCommand } from "../browser/commandWords";

/** A wake is promised only after the refused task's place was saved. */
export function noSlotWords(facts: {
  count: string;
  computer: string;
  line: "joined" | "unsaved" | "unwoken";
}): string {
  const taken = `${facts.count} task browsers are already open or opening on ${facts.computer}, the most it runs at once.`;
  if (facts.line === "joined")
    return `${taken} This task is in line and you will be woken when a browser frees and its turn comes. Do other work or end your turn meanwhile.`;
  const unsaved =
    facts.line === "unsaved"
      ? " This task could not be put in line, because its place could not be saved, so no wake will come."
      : "";
  return `${taken}${unsaved} Try again later, or carry on without it.`;
}

/** Model-facing text remains English, like the other browser wakes. */
export function browserSlotWords(): string {
  return `A task browser became available on the computer your task runs on. If you still need a page, try opening it with ${browserCommand("open <url>")}. No slot is reserved: if another task opened first, a refused open puts this task back in line.`;
}
