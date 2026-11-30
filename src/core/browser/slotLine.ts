import type { KeptPages } from "./keptPages";

export type BrowserSlot = { once: string };

type Place = { since: number; once?: string; sending?: boolean };

export type SlotLineOptions = {
  max: number;
  session: string;
  open: { readonly size: number; has: (taskId: string) => boolean };
  now: () => number;
  kept?: Pick<KeptPages, "waiting" | "setWaiting"> | undefined;
  wake?:
    | ((taskId: string, slot: BrowserSlot, done: (delivered: boolean) => void) => unknown)
    | undefined;
  wakes?: (() => boolean) | undefined;
};

/** FIFO notification only: a wake never reserves browser capacity. */
export class SlotLine {
  private readonly places = new Map<string, Place>();
  private readonly opening: string[] = [];
  private readonly unremoved = new Set<string>();
  private last = 0;
  private sent = 0;
  private free: number;
  private closed = false;

  constructor(private readonly options: SlotLineOptions) {
    this.free = Math.max(0, options.max - options.open.size);
  }

  has(taskId: string): boolean {
    return this.places.has(taskId);
  }

  take(taskId: string): "full" | (() => void) {
    this.settle();
    if (this.used() >= this.options.max) return "full";
    this.opening.push(taskId);
    this.settle();
    let taken = true;
    return () => {
      if (!taken) return;
      taken = false;
      this.opening.splice(this.opening.indexOf(taskId), 1);
      this.settle();
    };
  }

  join(taskId: string): "joined" | "unsaved" | "unwoken" {
    if (!this.waking()) return "unwoken";
    const existing = this.places.get(taskId);
    if (!existing || existing.once) {
      const kept = existing ? undefined : this.kept(taskId);
      const since = kept ?? Math.max(this.options.now(), this.last + 1);
      if (kept === undefined && this.options.kept) {
        if (!this.options.kept.setWaiting(taskId, since)) return "unsaved";
        this.unremoved.delete(taskId);
      }
      this.last = Math.max(this.last, since);
      this.places.set(taskId, { since });
    }
    return "joined";
  }

  leave(taskId: string): void {
    const existed = this.places.delete(taskId);
    if (existed || this.kept(taskId) !== undefined) this.erase(taskId);
  }

  resume(taskIds: readonly string[]): void {
    const restored: [string, Place][] = [];
    for (const taskId of taskIds) {
      const since = this.kept(taskId);
      if (since === undefined || this.places.has(taskId)) continue;
      const place = { since };
      this.places.set(taskId, place);
      restored.push([taskId, place]);
      this.last = Math.max(this.last, since);
    }
    // Restart closes every browser, so each surviving waiter receives one notification.
    for (const [taskId, place] of restored.sort(([, a], [, b]) => a.since - b.since)) {
      this.owe(taskId, place);
    }
    this.reconsider();
  }

  reconsider(): void {
    this.settle();
  }

  settle(): void {
    this.eraseAgain();
    if (this.closed) return;
    const free = Math.max(0, this.options.max - this.used());
    let freed = Math.max(0, free - this.free);
    this.free = free;
    for (const [taskId, place] of this.inOrder()) {
      if (freed === 0) break;
      if (place.once || this.options.open.has(taskId) || this.opening.includes(taskId)) continue;
      this.owe(taskId, place);
      freed--;
    }
    if (!this.waking()) return;
    for (const [taskId, place] of this.inOrder()) {
      if (!place.once || place.sending || this.places.get(taskId) !== place) continue;
      const once = place.once;
      place.sending = true;
      const done = (delivered: boolean): void => {
        if (this.places.get(taskId) !== place || place.once !== once) return;
        place.sending = false;
        if (delivered) this.leave(taskId);
      };
      try {
        if (this.options.wake?.(taskId, { once }, done) !== false) done(true);
      } catch (error) {
        done(false);
        console.warn("[browser] notification delivery failed:", error);
      }
    }
  }

  close(): void {
    this.closed = true;
    this.eraseAgain();
  }

  private owe(taskId: string, place: Place): void {
    place.once ??= `browser-slot:${this.options.session}:${taskId}:${++this.sent}`;
  }

  private waking(): boolean {
    return !this.closed && this.options.wake !== undefined && this.options.wakes?.() !== false;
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
    return (
      this.options.open.size +
      this.opening.filter((taskId) => !this.options.open.has(taskId)).length
    );
  }

  private inOrder(): [string, Place][] {
    return [...this.places].sort(([, a], [, b]) => a.since - b.since);
  }
}
