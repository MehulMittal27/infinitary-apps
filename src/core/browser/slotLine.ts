/**
 * This computer's wait list for a task browser (docs/task-browser.md,
 * "Waiting for a free browser"). A crewmate's refused open joins it, first
 * come, and a slot that frees is held for the task first in line, whose
 * crewmate is woken once. Each place is kept in its task's folder, so after
 * a restart, which ends every browser, each is woken again.
 *
 * Every change is made and kept in one synchronous step, so two tasks that
 * join or leave at once never lose each other's place.
 */
import type { KeptPages } from "./keptPages";

/** How long a freed slot waits for the task it is held for. */
export const SLOT_HOLD_MS = 5 * 60 * 1000;

/** What a waiting task's wake says. */
export type BrowserSlot = {
  /** A slot is held for the task from now; otherwise its place waits for a later one. */
  held: boolean;
  /** This wake's own name: the run, the task and how many this run has sent. */
  once: string;
};

type Place = {
  since: number;
  /** Ends the hold's clock; present while a slot is held for this task. */
  release?: (() => void) | undefined;
};

export type SlotLineOptions = {
  max: number;
  session: string;
  /** Each task's open browser. */
  open: { readonly size: number; has: (taskId: string) => boolean };
  timer: (ms: number, fn: () => void) => () => void;
  now: () => number;
  /** Where places are kept across a restart; with none, a restart forgets them. */
  kept?: Pick<KeptPages, "waiting" | "setWaiting"> | undefined;
  /** Wakes a waiting task's crewmate; with none, no task joins. */
  wake?: ((taskId: string, slot: BrowserSlot) => void) | undefined;
  /** Whether a wake would arrive now; yes when absent. */
  wakes?: (() => boolean) | undefined;
};

export class SlotLine {
  private readonly places = new Map<string, Place>();
  /** The tasks whose browser is starting, which takes its slot before it is open. */
  private readonly opening: string[] = [];
  private last = 0;
  private sent = 0;
  private closed = false;

  constructor(private readonly options: SlotLineOptions) {}

  has(taskId: string): boolean {
    return this.places.has(taskId);
  }

  /**
   * Why a new browser may not start for the task now: every slot is open or
   * opening, or what is free is held for other tasks. The captain's own open
   * passes every hold.
   */
  refusal(taskId: string, captain = false): "full" | "held" | undefined {
    const used = this.used();
    if (used >= this.options.max) return "full";
    if (captain || this.places.get(taskId)?.release) return undefined;
    return used + this.reserved() < this.options.max ? undefined : "held";
  }

  /** The task's browser is starting; call the answer when that ends, opened or not. */
  starting(taskId: string): () => void {
    this.opening.push(taskId);
    return () => {
      this.opening.splice(this.opening.indexOf(taskId), 1);
      this.settle();
    };
  }

  /** A refused task takes its place, or keeps the one it has; false when no wake would reach it. */
  join(taskId: string): boolean {
    if (!this.waking()) return false;
    if (!this.places.has(taskId)) {
      // A place kept from before this run read the line is still the task's.
      const kept = this.options.kept?.waiting(taskId);
      const since = kept ?? Math.max(this.options.now(), this.last + 1);
      this.last = Math.max(this.last, since);
      this.places.set(taskId, { since });
      if (kept === undefined) this.options.kept?.setWaiting(taskId, since);
    }
    this.settle();
    return true;
  }

  /** The task leaves: its browser opened, its hold ran out, or it closed. */
  leave(taskId: string): void {
    const place = this.places.get(taskId);
    place?.release?.();
    this.places.delete(taskId);
    // A place kept but not yet read by this run goes too.
    if (place || this.options.kept?.waiting(taskId) !== undefined) {
      this.options.kept?.setWaiting(taskId, undefined);
    }
    if (place) this.settle();
  }

  /**
   * After a restart every browser is gone, so each of these tasks still in
   * line is woken, in line order: those a slot can be held for are told
   * so, the rest that they keep their place.
   */
  resume(taskIds: readonly string[]): void {
    if (!this.waking()) return;
    const found = new Set<string>();
    for (const taskId of taskIds) {
      const since = this.options.kept?.waiting(taskId);
      if (since === undefined || this.places.has(taskId)) continue;
      this.places.set(taskId, { since });
      this.last = Math.max(this.last, since);
      found.add(taskId);
    }
    this.settle();
    for (const [taskId, place] of this.inOrder()) {
      if (found.has(taskId) && !place.release) this.send(taskId, false);
    }
  }

  /**
   * Slots changed. The captain's own open may have taken a held one: the
   * newest hold then gives way and keeps its place. Then each free slot is
   * held for the next task in line.
   */
  settle(): void {
    if (this.closed) return;
    const { open, max } = this.options;
    const held: Place[] = [];
    for (const [taskId, place] of this.inOrder()) {
      if (!place.release) continue;
      // A task with a browser open fills a slot of its own, so it holds none besides.
      if (open.has(taskId)) this.unhold(place);
      else held.push(place);
    }
    // Open browsers alone decide: a start that fails takes no task's hold.
    while (held.length > 0 && open.size + held.length > max) this.unhold(held.pop() as Place);
    if (!this.waking()) return;
    // Read afresh for each hold: a wake may change the line before the next.
    while (this.used() + this.reserved() < max) {
      const next = this.inOrder().find(
        ([taskId, place]) => !place.release && !open.has(taskId) && !this.opening.includes(taskId),
      );
      if (!next) return;
      const [taskId, place] = next;
      place.release = this.options.timer(SLOT_HOLD_MS, () => this.leave(taskId));
      this.send(taskId, true);
    }
  }

  /** The app quits: no hold's clock runs on, and every kept place stays for the next start. */
  close(): void {
    this.closed = true;
    for (const place of this.places.values()) this.unhold(place);
  }

  private waking(): boolean {
    return !this.closed && this.options.wake !== undefined && this.options.wakes?.() !== false;
  }

  private unhold(place: Place): void {
    place.release?.();
    place.release = undefined;
  }

  private send(taskId: string, held: boolean): void {
    this.sent += 1;
    const once = `browser-slot:${this.options.session}:${taskId}:${this.sent}`;
    this.options.wake?.(taskId, { held, once });
  }

  private used(): number {
    return this.options.open.size + this.opening.length;
  }

  /** Held slots no browser has yet begun to fill. */
  private reserved(): number {
    let count = 0;
    for (const [taskId, place] of this.places) {
      if (place.release && !this.opening.includes(taskId)) count += 1;
    }
    return count;
  }

  private inOrder(): [string, Place][] {
    return [...this.places].sort(([, a], [, b]) => a.since - b.since);
  }
}
