import type { SessionInput } from "@shared/sessionInput";
import { currentSlotWords } from "../prompts/browserSlot";
import type { SessionSpec } from "./session";

export function readSessionInput(
  input: SessionInput,
  read: SessionSpec["currentInput"],
): SessionInput {
  // A restored offer without an owning wait list is not a live reservation.
  return read?.(input) ?? currentSlotWords(input, () => false);
}
