/**
 * This computer's wait list for a task browser (docs/task-browser.md,
 * "Waiting for a free browser"). A crewmate's refused open joins it, first
 * come, and a slot that frees is held for the task first in line, whose
 * crewmate is woken once. Each place is kept in its task's folder, so after
 * a restart, which ends every browser, each is woken again.
 *
 * Every change is made and kept in one synchronous step, so two tasks that
 * join or leave at once never lose each other's place, and a slot is checked
 * and taken in one, so opens that wait on something afterwards never pass the
 * limit together.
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
  /** When the hold ends (epoch ms); unset while its wake, and so its clock, waits to be sent. */
  deadline?: number | undefined;
  /** The current wake's name, queued or sent; retries keep this identity. */
  offer?: string | undefined;
  /** Reconnect owes a wake after restart or a permanently unsent ask the link removed. */
  untold?: boolean;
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
  /** Return false for a deferred send, then report its first-write disposition through `sent`. */
  wake?:
    | ((taskId: string, slot: BrowserSlot, sent: (accepted: boolean) => void) => unknown)
    | undefined;
  /** What a wake said no longer stands, so it must not be delivered as an offer. */
  ended?: ((taskId: string, once: string) => void) | undefined;
  /** Whether wakes reach the tasks at all, now or once reached; yes when absent. */
  wakes?: (() => boolean) | undefined;
  /** Whether a wake sent now would leave this computer; yes when absent. */
  reachable?: (() => boolean) | undefined;
};

export class SlotLine {
  private readonly places = new Map<string, Place>();
  /** The tasks whose browser is on its way, which takes its slot before it is open. */
  private readonly opening: string[] = [];
  /** Places left that the disk still holds: never read back, and removed again at each change. */
  private readonly unremoved = new Set<string>();
  private last = 0;
  private sent = 0;
  private closed = false;

  constructor(private readonly options: SlotLineOptions) {}

  has(taskId: string): boolean {
    return this.places.has(taskId);
  }

  /**
   * Takes a slot for a new browser of the task, or says why none may start:
   * every slot is open or opening, or what is free is held for other tasks.
   * The captain's own open passes every hold. Call the answer once the open
   * has ended, with a browser or without; calling it again does nothing.
   */
  take(taskId: string, captain = false): "full" | "held" | (() => void) {
    this.settle();
    const used = this.used();
    if (used >= this.options.max) return "full";
    const passes = captain || this.places.get(taskId)?.release !== undefined;
    if (!passes && used + this.reserved() >= this.options.max) return "held";
    this.opening.push(taskId);
    let taken = true;
    return () => {
      if (!taken) return;
      taken = false;
      this.opening.splice(this.opening.indexOf(taskId), 1);
      this.settle();
    };
  }

  /**
   * A refused task takes its place, or keeps the one it has. It has none when
   * no wake would reach it, or when the place could not be saved.
   */
  join(taskId: string): "joined" | "unsaved" | "unwoken" {
    if (!this.waking()) return "unwoken";
    if (!this.places.has(taskId)) {
      // A place kept from before this run read the line is still the task's.
      const kept = this.kept(taskId);
      const since = kept ?? Math.max(this.options.now(), this.last + 1);
      if (kept === undefined && this.options.kept) {
        if (!this.options.kept.setWaiting(taskId, since)) return "unsaved";
        this.unremoved.delete(taskId);
      }
      this.last = Math.max(this.last, since);
      this.places.set(taskId, { since });
    }
    this.settle();
    return "joined";
  }

  /** The task leaves: its browser opened, its hold ran out, it closed or it moved away. */
  leave(taskId: string): void {
    if (this.forget(taskId)) this.settle();
  }

  private forget(taskId: string): boolean {
    const place = this.places.get(taskId);
    this.places.delete(taskId);
    if (place) {
      this.unhold(taskId, place);
      this.retract(taskId, place);
    }
    // A place kept but not yet read by this run goes too.
    if (place || this.kept(taskId) !== undefined) this.erase(taskId);
    return place !== undefined;
  }

  /**
   * Whether a slot is this task's now. Asked as input goes to its model, so it
   * reads the clock too: a sleeping computer's timer fires late.
   */
  holds(taskId: string, offer: string): boolean {
    const place = this.places.get(taskId);
    if (!place?.release || place.offer !== offer) return false;
    return place.deadline === undefined || this.options.now() < place.deadline;
  }

  /**
   * After a restart every browser is gone, so each of these tasks still in
   * line is owed a wake, sent in line order: those a slot can be held for
   * are told so, the rest that they keep their place.
   */
  resume(taskIds: readonly string[]): void {
    if (!this.waking()) return;
    for (const taskId of taskIds) {
      const since = this.kept(taskId);
      if (since === undefined || this.places.has(taskId)) continue;
      this.places.set(taskId, { since, untold: true });
      this.last = Math.max(this.last, since);
    }
    this.reconsider();
  }

  /** Wakes reach their tasks again: free slots are held, and every wake still owed goes. */
  reconsider(): void {
    this.settle();
  }

  /**
   * Slots changed. The captain's own open may have taken a held one: the
   * newest hold then gives way and keeps its place. Then each free slot is
   * held for the next task in line.
   */
  settle(): void {
    // Timers can run late after sleep; admission and assignment use the same deadline as delivery.
    const now = this.options.now();
    for (const [taskId, place] of this.inOrder()) {
      if (place.deadline !== undefined && place.deadline <= now) this.forget(taskId);
    }
    this.eraseAgain();
    if (this.closed) return;
    const { open, max } = this.options;
    const held: [string, Place][] = [];
    for (const [taskId, place] of this.inOrder()) {
      if (!place.release) continue;
      // A task with a browser open fills a slot of its own, so it holds none besides.
      if (open.has(taskId)) this.unhold(taskId, place);
      else held.push([taskId, place]);
    }
    // Open browsers alone decide: a start that fails takes no task's hold.
    while (held.length > 0 && open.size + held.length > max) {
      this.unhold(...(held.pop() as [string, Place]));
    }
    if (!this.waking()) return;
    // Read afresh for each hold: a wake may change the line before the next.
    while (this.used() + this.reserved() < max) {
      const next = this.inOrder().find(
        ([taskId, place]) => !place.release && !open.has(taskId) && !this.opening.includes(taskId),
      );
      if (!next) break;
      const [taskId, place] = next;
      this.retract(taskId, place);
      // Reserve every available turn before sending any owed wake, so a newer
      // reservation cannot be sent ahead of an older one kept while offline.
      place.release = () => {};
    }
    if (!this.reachable()) return;
    for (const [taskId, place] of this.inOrder()) {
      if (this.places.get(taskId) !== place) continue;
      if (place.release) {
        if (place.deadline === undefined && place.offer === undefined)
          this.send(taskId, place, true);
      } else if (place.untold) {
        this.send(taskId, place, false);
      }
    }
  }

  private release(place: Place): void {
    place.release?.();
    place.release = undefined;
    place.deadline = undefined;
  }

  /**
   * The app quits: no hold's clock runs on, and every kept place stays for the
   * next start, whose wakes replace any this run's left unread.
   */
  close(): void {
    this.closed = true;
    for (const place of this.places.values()) this.release(place);
    this.eraseAgain();
  }

  private waking(): boolean {
    return !this.closed && this.options.wake !== undefined && this.options.wakes?.() !== false;
  }

  private reachable(): boolean {
    return this.options.reachable?.() !== false;
  }

  /** Ends a hold, and with it what the wake that offered it said. */
  private unhold(taskId: string, place: Place): void {
    if (!place.release) return;
    this.release(place);
    this.retract(taskId, place);
  }

  private retract(taskId: string, place: Place): void {
    const { offer } = place;
    if (offer === undefined) return;
    place.offer = undefined;
    this.options.ended?.(taskId, offer);
  }

  private send(taskId: string, place: Place, held: boolean): void {
    this.retract(taskId, place);
    this.sent += 1;
    const once = `browser-slot:${this.options.session}:${taskId}:${this.sent}`;
    place.offer = once;
    place.untold = false;
    const sent = (accepted: boolean): void => {
      if (this.closed || this.places.get(taskId) !== place || place.offer !== once) return;
      // Once a write may have reached the home, retries never replace its name or restart its clock.
      if (place.deadline !== undefined) return;
      if (!accepted) {
        place.offer = undefined;
        place.untold = true;
      } else if (held && place.release) {
        place.deadline = this.options.now() + SLOT_HOLD_MS;
        place.release = this.options.timer(SLOT_HOLD_MS, () => this.leave(taskId));
      }
    };
    if (this.options.wake?.(taskId, { held, once }, sent) !== false) sent(true);
  }

  private kept(taskId: string): number | undefined {
    return this.unremoved.has(taskId) ? undefined : this.options.kept?.waiting(taskId);
  }

  private erase(taskId: string): void {
    if (this.options.kept?.setWaiting(taskId, undefined) === false) this.unremoved.add(taskId);
    else this.unremoved.delete(taskId);
  }

  private eraseAgain(): void {
    for (const taskId of [...this.unremoved]) this.erase(taskId);
  }

  private used(): number {
    const { open } = this.options;
    // A start's own browser is open a moment before the start ends.
    return open.size + this.opening.filter((taskId) => !open.has(taskId)).length;
  }

  /** Held slots no browser has yet begun to fill. */
  private reserved(): number {
    let count = 0;
    const waking = this.waking();
    for (const [taskId, place] of this.places) {
      // With no home that takes wakes, one nobody was sent keeps no task out.
      if (place.deadline === undefined && !waking) continue;
      if (place.release && !this.opening.includes(taskId)) count += 1;
    }
    return count;
  }

  private inOrder(): [string, Place][] {
    return [...this.places].sort(([, a], [, b]) => a.since - b.since);
  }
}
