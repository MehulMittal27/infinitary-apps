import { describe, expect, it } from "vitest";
import type { WebSocket } from "ws";
import { home } from "../../../tests/helpers/connectionHome";
import { dialHome } from "./dial";
import { HomeLink } from "./homeLink";

// The approved browser wait starts its clock only after the wake's write is accepted.
describe("a work request's first-send disposition", () => {
  async function connected() {
    const at = await home();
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
      return { at, link, socket };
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
