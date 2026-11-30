import type { TaskBrowserControl } from "@shared/taskBrowser";
import { browserCommand } from "../browser/commandWords";

export function browserControlWords(
  control: TaskBrowserControl | "crewmate" | undefined,
  waiting?: boolean,
): string | undefined {
  if (control === undefined || control === "crewmate") return undefined;
  if (control === "waiting") {
    if (waiting === false) return undefined;
    return `You asked the captain to take over this task's browser, so it is paused: your browser commands refuse until the captain takes control and returns it, and then you are woken once to take a fresh look. Do other work that does not need the browser, or end your turn. ${browserCommand("withdraw")} takes the request back and keeps the browser as it is; ${browserCommand("stop")} takes it back and stops the browser.`;
  }
  return "The captain has control of this task's browser: you cannot see or use the page until the captain returns it, and then you are woken once to take a fresh look. Do other work that does not need the browser, or end your turn.";
}
