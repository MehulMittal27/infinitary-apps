import { expect, test } from "@playwright/test";
import { launchApp } from "./launch";
import { commandSearch, pressWindowKey } from "./windowKeys";

test("settings search opens and focuses a row without changing its setting", async () => {
  const launched = await launchApp({ withMockProvider: true });
  const { app, page } = launched;
  const search = commandSearch(page);
  try {
    const before = await page.evaluate(async () => ({
      summary: await window.infinitary.settings.getSummaryPoint(),
      appearance: await window.infinitary.settings.getAppearance(),
      limit: (await window.infinitary.settings.getCostLimit()).limit,
    }));
    const examples = [
      {
        query: "summarize",
        section: "subscriptions",
        id: "summary-point",
        label: "Intelligence: Summarize long conversations at",
      },
      { query: "theme", section: "appearance", id: "theme", label: "Appearance: Theme" },
      {
        query: "spending limit",
        section: "subscriptions",
        id: "cost-limit",
        label: "Intelligence: Ask before a task spends more than",
      },
    ];
    for (const example of examples) {
      for (const method of ["keyboard", "pointer"]) {
        await pressWindowKey(app, "k", ["meta"]);
        await expect(search.field).toBeFocused();
        await search.field.fill(example.query);
        const id = `setting:${example.section}/${example.id}`;
        const result = search.row(id);
        await expect(result).toBeVisible();
        await expect(result).toHaveAttribute("aria-label", example.label);
        if (method === "pointer") {
          await result.click();
        } else {
          const ids = await search.rows.evaluateAll((rows) =>
            rows.map((row) => row.getAttribute("data-command")),
          );
          const index = ids.indexOf(id);
          expect(index).toBeGreaterThanOrEqual(0);
          for (let step = 0; step < index; step++) await page.keyboard.press("ArrowDown");
          await page.keyboard.press("Enter");
        }
        await expect(
          page.locator(
            `[data-settings-section="${example.section}"] [data-setting="${example.id}"]`,
          ),
        ).toBeFocused();
      }
    }
    await page.evaluate(async () => {
      await window.infinitary.repos.setup({ kind: "init", name: "wallet", key: "WAL" });
      await window.infinitary.repos.setup({ kind: "init", name: "wallet-api", project: "WAL" });
    });
    await page.locator('[role="tab"][id$="-tab-projects"]').click();
    await page.locator('[data-project-group="WAL"]').getByRole("button").click();
    await expect(page.locator("[data-project-back]")).toBeVisible();
    await pressWindowKey(app, "k", ["meta"]);
    await search.field.fill("new projects go in");
    await search.row("setting:projects/projects-folder").click();
    await expect(
      page.locator('[data-settings-section="projects"] [data-setting="projects-folder"]'),
    ).toBeFocused();

    expect(
      await page.evaluate(async () => ({
        summary: await window.infinitary.settings.getSummaryPoint(),
        appearance: await window.infinitary.settings.getAppearance(),
        limit: (await window.infinitary.settings.getCostLimit()).limit,
      })),
    ).toEqual(before);
  } finally {
    await launched.close();
  }
});
