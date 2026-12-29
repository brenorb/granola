import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

const html = readFileSync(join(import.meta.dirname, "../../../docs/verification/statecharts.html"), "utf8");
const doc = new DOMParser().parseFromString(html, "text/html");
const models = JSON.parse(doc.querySelector("#data").textContent);
const paths = JSON.parse(doc.querySelector("#paths-data").textContent);

it("keeps historical violations separate and reports full counts for focused views", () => {
  expect(models.History.report).toContain("NoForgottenCancellation breaks");
  expect(models.History.report).toContain("NoOvertakenSend breaks");
  const current = Object.entries(models).filter(([key]) => key !== "History");
  expect(current.length).toBeGreaterThanOrEqual(13);
  for (const [key, model] of current) {
    expect(model.spec).toContain("MODULE " + key);
    expect(model.report).toContain("Rules that hold");
    expect(model.report).not.toMatch(/ breaks|Rules not checked/);
    expect(model.report.match(/TLC reached ([\d,]+) states/)[1]).toBe(model.total);
    expect(model.report.includes("## Focused run")).toBe(model.focus);
    expect(model.svg).toContain("<svg");
    expect(model.mmd).toContain("stateDiagram-v2");
  }
});

it("follows real chart edges to the expected outcome in every highlighted retry", () => {
  for (const [key, scenarios] of Object.entries(paths)) {
    const { mmd } = models[key];
    for (const [scenario, ids] of Object.entries(scenarios)) {
      const lines = mmd.split("\n").map((line) => line.trim());
      let from = "[*]";
      for (const id of ids) {
        expect(
          lines.some(
            (line) => line.startsWith(from + " --> s" + id + ":") || line === from + " --> s" + id,
          ),
          scenario,
        ).toBe(true);
        from = "s" + id;
      }
      const sent = key === "History" || scenario === "Already sent";
      expect(
        lines.some((line) =>
          line.startsWith(from + ": " + (sent ? "Open order sent" : "Stale retry blocked")),
        ),
      ).toBe(true);
    }
  }
});
