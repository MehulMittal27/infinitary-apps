import { describe, expect, it } from "vitest";
import type { WebSocket } from "ws";
import { home, standInCore } from "../../../tests/helpers/connectionHome";
import { deferred } from "../../../tests/helpers/deferred";
import { CONTRACT_CHANGES, contractChange, listsChange } from "../connection/contractChanges";
import { dialHome } from "./dial";
import { HomeLink } from "./homeLink";

// The approved browser wait starts its clock only after the wake's write is accepted.
describe("a work request's first-send disposition", () => {
  async function connected(options?: Parameters<typeof home>[0]) {
    const at = await home(options);
    const grant = await at.join("work");
    const sockets: WebSocket[] = [];
    const link = new HomeLink({
      grant,
      dial: async (dialing) => {
        const socket = await dialHome(dialing);
        sockets.push(socket);
        return socket;
      },
      onPush: () => {},
      retryMs: [20],
      pingMs: 60_000,
    });
    link.start();
    try {
      await expect.poll(() => link.connection()).not.toBeNull();
      const socket = sockets.at(-1);
      if (!socket) throw new Error("The welcomed link has no socket.");
      return { at, link, socket, sockets };
    } catch (error) {
      link.close();
      throw error;
    }
  }

  it("does not count a welcomed socket that has begun closing as a sent request", async () => {
    const { link, socket } = await connected();
    try {
      socket.close();
      const abort = new AbortController();
      const dispositions: boolean[] = [];
      const request = link.ask(
        "inf:work:progress",
        [{ task: "t1", callId: "call-1", text: "Working." }],
        abort.signal,
        undefined,
        (accepted) => {
          dispositions.push(accepted);
        },
      );
      const completion = request.then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
      expect(dispositions).toEqual([]);
      abort.abort();
      expect(await completion).toMatchObject({ error: { everSent: false } });
      expect(dispositions).toEqual([false]);
    } finally {
      link.close();
    }
  });

  it("confirms an accepted write once before its real home answers", async () => {
    const { at, link } = await connected();
    try {
      const dispositions: boolean[] = [];
      const request = link.ask(
        "inf:work:progress",
        [{ task: "t1", callId: "call-1", text: "Working." }],
        undefined,
        undefined,
        (accepted) => {
          dispositions.push(accepted);
        },
      );
      const completion = request.then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
      expect(dispositions).toEqual([true]);
      expect(await completion).toEqual({ value: { text: "Noted." } });
      expect(dispositions).toEqual([true]);
      expect(at.asked.filter((entry) => entry.channel === "inf:work:progress")).toHaveLength(1);
    } finally {
      link.close();
    }
  });

  it("keeps an accepted request's identity through an incompatible welcome", async () => {
    const changes = [...CONTRACT_CHANGES.names];
    const slotChange = contractChange("browser-slot-wake");
    const core = standInCore();
    const release = deferred<void>();
    let first = true;
    const dispatch: typeof core.dispatch = async (channel, args, actor, viewer) => {
      const answer = core.dispatch(channel, args, actor, viewer);
      if (channel === "inf:work:progress" && first) {
        first = false;
        await release.promise;
      }
      return answer;
    };
    const { link, socket, sockets } = await connected({ changes, dispatch });
    const args = [{ task: "t1", callId: "call-1", text: "Working." }];
    const barrier = [{ task: "barrier", callId: "barrier-1", text: "Connected." }];
    const dispositions: boolean[] = [];
    let answered = false;
    try {
      const completion = link
        .ask(
          "inf:work:progress",
          args,
          undefined,
          () => (listsChange(link.state().homeChanges, slotChange) ? true : "wait"),
          (accepted) => dispositions.push(accepted),
        )
        .then(
          (value) => ({ value }),
          (error: unknown) => ({ error }),
        )
        .then((result) => {
          answered = true;
          return result;
        });
      await expect.poll(() => core.asked.length).toBe(1);
      changes.splice(0);
      socket.terminate();
      await expect.poll(() => link.state().homeChanges).toEqual([]);
      await link.ask("inf:work:progress", barrier);
      expect(answered).toBe(false);
      expect(core.asked.map(({ args }) => args)).toEqual([args, barrier]);
      changes.push(...CONTRACT_CHANGES.names);
      sockets.at(-1)?.terminate();
      expect(await completion).toHaveProperty("value");
      expect(core.asked.map(({ args }) => args)).toEqual([args, barrier, args]);
      expect(dispositions).toEqual([true]);
    } finally {
      release.resolve();
      link.close();
    }
  });

  it("reports a request refused by the current home's contract as permanently unsent", async () => {
    const { at, link } = await connected();
    try {
      const dispositions: boolean[] = [];
      await expect(
        link.ask(
          "inf:work:progress",
          [{ task: "t1", callId: "call-1", text: "Working." }],
          undefined,
          () => false,
          (accepted) => {
            dispositions.push(accepted);
          },
        ),
      ).rejects.toThrow("does not take this request");
      expect(dispositions).toEqual([false]);
      expect(at.asked.filter((entry) => entry.channel === "inf:work:progress")).toHaveLength(0);
    } finally {
      link.close();
    }
  });
});
