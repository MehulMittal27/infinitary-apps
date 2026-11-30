import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import type { ImageContent, TextContent, UserMessage } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { type BrowserSlotRange, browserSlotRangesSchema } from "@shared/sessionInput";
import { readSessionInput } from "../session/liveInput";
import type { SessionSpec } from "../session/session";

// Pi copies request content; this identity links those copies to the canonical entry.
type NativeText = TextContent & {
  infinitaryBrowserSlots?: BrowserSlotRange[];
  infinitaryInputId?: string;
};
type NativeMessage = AgentSession["messages"][number];
type InputScope = {
  kind: "prompt" | "steer";
  id: string;
  sha256: string;
  browserSlots: BrowserSlotRange[];
  used: boolean;
};

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const textOf = (message: UserMessage): string =>
  typeof message.content === "string"
    ? message.content
    : message.content.map((part) => (part.type === "text" ? part.text : "")).join("");

function inputIdOf(message: NativeMessage): string | undefined {
  if (message.role !== "user" || typeof message.content === "string") return undefined;
  for (const part of message.content) {
    if (part.type === "text" && typeof (part as NativeText).infinitaryInputId === "string")
      return (part as NativeText).infinitaryInputId;
  }
  return undefined;
}

export class PiLiveInput {
  private readonly scope = new AsyncLocalStorage<InputScope>();
  private installed = false;

  constructor(
    private readonly session: AgentSession,
    private readonly read: SessionSpec["currentInput"],
    private readonly changed: (message: object, text: string) => void,
  ) {}

  private install(): void {
    if (this.installed) return;
    this.installed = true;
    const agent = this.session.agent;
    const prompt = agent.prompt.bind(agent);
    agent.prompt = (input: string | NativeMessage | NativeMessage[], images?: ImageContent[]) => {
      this.tag("prompt", input);
      return typeof input === "string" ? prompt(input, images) : prompt(input);
    };
    const steer = agent.steer.bind(agent);
    agent.steer = (message) => {
      this.tag("steer", message);
      return steer(message);
    };
  }

  withInput<T>(
    kind: InputScope["kind"],
    text: string,
    browserSlots: BrowserSlotRange[] | undefined,
    send: () => T,
  ): T {
    if (!browserSlots?.length) return send();
    this.install();
    return this.scope.run(
      { kind, id: randomUUID(), sha256: sha256(text), browserSlots, used: false },
      send,
    );
  }

  private tag(kind: InputScope["kind"], input: string | NativeMessage | NativeMessage[]): void {
    const scope = this.scope.getStore();
    if (!scope || scope.used || scope.kind !== kind || typeof input === "string") return;
    for (const message of Array.isArray(input) ? input : [input]) {
      if (message.role !== "user" || typeof message.content === "string") continue;
      // An inherited async scope must not attach ranges to a different internal input.
      if (sha256(textOf(message)) !== scope.sha256) continue;
      const first = message.content.find((part): part is TextContent => part.type === "text");
      if (!first) continue;
      (first as NativeText).infinitaryBrowserSlots = scope.browserSlots;
      (first as NativeText).infinitaryInputId = scope.id;
      scope.used = true;
      return;
    }
  }

  hasRanges(messages: NativeMessage[]): boolean {
    return messages.some(
      (message) =>
        message.role === "user" &&
        Array.isArray(message.content) &&
        message.content.some(
          (part) =>
            part.type === "text" && (part as NativeText).infinitaryBrowserSlots !== undefined,
        ),
    );
  }

  prefixBefore(message: object): NativeMessage[] | undefined {
    const entries = this.session.sessionManager.buildSessionProjection().entries;
    const at = entries.findIndex(
      (entry) => entry.sourceEntry.type === "message" && entry.sourceEntry.message === message,
    );
    return at < 0 ? undefined : entries.slice(0, at).flatMap((entry) => entry.messages);
  }

  project(messages: NativeMessage[]): NativeMessage[] {
    if (!this.hasRanges(messages)) return messages;
    const manager = this.session.sessionManager;
    const entries = manager.buildSessionProjection().entries;
    return messages.map((message) => {
      if (
        message.role !== "user" ||
        typeof message.content === "string" ||
        !this.hasRanges([message])
      )
        return message;
      const id = inputIdOf(message);
      const entry = entries.find(
        (entry) =>
          (entry.sourceEntry.type === "message" &&
            (entry.sourceEntry.message === message ||
              (id !== undefined && inputIdOf(entry.sourceEntry.message) === id))) ||
          entry.messages.some(
            (projected) => projected.role === "user" && projected.content === message.content,
          ),
      );
      const canonical = entry?.messages.find((projected) => projected.role === "user") ?? message;
      if (canonical.role !== "user" || typeof canonical.content === "string") return canonical;
      const content = canonical.content.map((part, index) => {
        if (part.type !== "text" || (part as NativeText).infinitaryBrowserSlots === undefined)
          return part;
        const visible: NativeText = { ...part };
        delete visible.infinitaryBrowserSlots;
        delete visible.infinitaryInputId;
        const entryId = entry?.sourceEntry.id;
        const read = () => {
          const latest = entryId
            ? manager
                .buildSessionProjection()
                .entries.find((item) => item.sourceEntry.id === entryId)
                ?.messages.find((item) => item.role === "user")
            : undefined;
          const current = latest ?? canonical;
          if (current.role !== "user" || typeof current.content === "string") return part.text;
          const block = current.content[index];
          if (block?.type !== "text") return part.text;
          const ranges = (block as NativeText).infinitaryBrowserSlots;
          if (ranges === undefined) return block.text;
          const resolved = readSessionInput(
            { text: block.text, browserSlots: browserSlotRangesSchema.parse(ranges) },
            this.read,
          );
          if (entryId && latest && resolved.text !== block.text) {
            const replacement: NativeText = { ...block, text: resolved.text };
            if (resolved.browserSlots?.length)
              replacement.infinitaryBrowserSlots = resolved.browserSlots;
            else {
              delete replacement.infinitaryBrowserSlots;
              delete replacement.infinitaryInputId;
            }
            const content = current.content.map((item, at) =>
              at === index ? replacement : { ...item },
            );
            manager.appendContextEdit(entryId, { content });
            this.changed(
              entry?.sourceEntry.type === "message" ? entry.sourceEntry.message : message,
              textOf({ ...current, content }),
            );
          }
          return resolved.text;
        };
        // A plain string would freeze the offer before the provider's authentication wait.
        return {
          ...visible,
          get text() {
            return read();
          },
        };
      });
      return { ...canonical, content };
    });
  }
}
