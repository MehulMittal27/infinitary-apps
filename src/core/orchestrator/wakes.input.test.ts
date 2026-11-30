import { expect, it } from "vitest";
import { harness } from "../../../tests/helpers/taskBrowserStandIn";
import { renderWakeInput } from "./wakes";

it("keeps fallback prose untyped when a carrier cannot be rendered", async () => {
  // Intent: the browser fix preserves ordinary quotations; wakes.ts serves malformed rows as data.
  const line = harness({ max: 1 });
  for (const task of ["busy", "waiting"])
    await line.browsers.forTask(task).navigate({ url: "http://localhost:5173/" });
  await line.browsers.forTask("busy").close();
  const slot = line.slots[0]?.slot;
  if (!slot) throw new Error("The task was not offered a browser.");
  const guidance = { kind: "browser-slot", held: slot.held, offer: slot.once } as const;
  const quoted = `Quoted fallback: ${renderWakeInput({ facts: guidance }).text}`;
  const row = JSON.parse(
    JSON.stringify({ facts: { kind: "responses-cancelled", guidance }, text: quoted }),
  );
  expect(renderWakeInput(row)).toEqual({ text: quoted });
});
