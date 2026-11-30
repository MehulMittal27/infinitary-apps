import { z } from "zod";

export const browserSlotRangesSchema = z.array(
  z.object({
    offer: z.string().min(1),
    start: z.number().int().nonnegative(),
    end: z.number().int().nonnegative(),
  }),
);

/** Offsets count UTF-16 code units, as String.slice does. */
export type BrowserSlotRange = z.infer<typeof browserSlotRangesSchema>[number];

export type SessionInput = { text: string; browserSlots?: BrowserSlotRange[] };

export function joinSessionInputs(
  parts: readonly (SessionInput | string | undefined)[],
): SessionInput {
  let text = "";
  let count = 0;
  const browserSlots: BrowserSlotRange[] = [];
  for (const part of parts) {
    if (part === undefined) continue;
    if (count++ > 0) text += "\n\n";
    const input = typeof part === "string" ? { text: part } : part;
    const offset = text.length;
    for (const range of input.browserSlots ?? [])
      browserSlots.push({ ...range, start: offset + range.start, end: offset + range.end });
    text += input.text;
  }
  return { text, ...(browserSlots.length ? { browserSlots } : {}) };
}
