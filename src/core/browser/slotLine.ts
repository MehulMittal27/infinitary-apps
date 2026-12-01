import { randomUUID } from "node:crypto";
import type { BrowserWait, KeptPages } from "./keptPages";

export type BrowserSlot = { once: string };

type Place = BrowserWait & { owed?: boolean; sending?: AbortController };

export type SlotLineOptions = {
  max: number;
  open: { readonly size: number; has: (taskId: string) => boolean };
  now: () => number;
  kept?: Pick<KeptPages, "waiting" | "setWaiting"> | undefined;
  wake?:
    | ((
        taskId: string,
        slot: BrowserSlot,
        done: (delivered: boolean) => void,
        signal: AbortSignal,
      ) => unknown)
    | undefined;
  wakes?: (() => boolean) | undefined;
};

/** FIFO notification only: a wake never reserves browser capacity. */
export class SlotLine {
  private readonly places = new Map<string, Place>();
  private readonly opening: string[] = [];
  private readonly unremoved = new Set<string>();
  private last = 0;
  private free: number;
  private closed = false;

  constructor(private readonly options: SlotLineOptions) {
    this.free = Math.max(0, options.max - options.open.size);
  }

  has(taskId: string, once?: string): boolean {
    const place = this.places.get(taskId);
    return (
      !!place &&
      (once === undefined || (!this.closed && place.owed === true && place.once === once))
    );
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
    if (!this.places.has(taskId)) {
      const kept = this.kept(taskId);
      const place = kept ?? {
        since: Math.max(this.options.now(), this.last + 1),
        once: `browser-slot:${randomUUID()}`,
      };
      if (!kept && this.options.kept) {
        if (!this.options.kept.setWaiting(taskId, place)) return "unsaved";
        this.unremoved.delete(taskId);
      }
      this.last = Math.max(this.last, place.since);
      this.places.set(taskId, place);
    }
    return "joined";
  }

  leave(taskId: string): void {
    if (this.closed) return;
    const place = this.places.get(taskId);
    this.places.delete(taskId);
    place?.sending?.abort();
    if (place || this.kept(taskId) !== undefined) this.erase(taskId);
    // Departure leaves its notification opportunity unspent, but only while capacity is free.
    if (place?.owed) this.free = Math.max(0, this.free - 1);
    this.settle();
  }

  resume(taskIds: readonly string[]): void {
    for (const taskId of taskIds) {
      const kept = this.kept(taskId);
      if (!kept || this.places.has(taskId)) continue;
      // Restart closes every browser; only newly restored places become owed.
      this.places.set(taskId, { ...kept, owed: true });
      this.last = Math.max(this.last, kept.since);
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
      if (place.owed || this.options.open.has(taskId) || this.opening.includes(taskId)) continue;
      place.owed = true;
      freed--;
    }
    if (!this.waking()) return;
    for (const [taskId, place] of this.inOrder()) {
      if (!place.owed || place.sending || this.places.get(taskId) !== place) continue;
      const sending = new AbortController();
      place.sending = sending;
      const done = (delivered: boolean): void => {
        if (this.closed || this.places.get(taskId) !== place || place.sending !== sending) return;
        place.sending = undefined;
        if (delivered) {
          // Acknowledgement spends the opportunity; unlike departure it does not pass it on.
          this.places.delete(taskId);
          this.erase(taskId);
        }
      };
      try {
        if (this.options.wake?.(taskId, { once: place.once }, done, sending.signal) !== false)
          done(true);
      } catch (error) {
        done(false);
        console.warn("[browser] notification delivery failed:", error);
      }
    }
  }

  close(): void {
    this.closed = true;
    for (const place of this.places.values()) place.sending?.abort();
    this.eraseAgain();
  }

  private waking(): boolean {
    return !this.closed && this.options.wake !== undefined && this.options.wakes?.() !== false;
  }

  private kept(taskId: string): BrowserWait | undefined {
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
