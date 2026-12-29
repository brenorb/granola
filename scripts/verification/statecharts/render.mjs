// Refresh only the embedded data. The viewer itself stays readable and editable.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const here = import.meta.dirname;
const root = resolve(here, "../../..");
const read = (...p) => readFileSync(join(...p), "utf8");
const work = resolve(process.argv[2]);
const revision = execFileSync("git", ["rev-parse", (process.argv[3] ?? "HEAD") + "^{commit}"], {
  cwd: root,
  encoding: "utf8",
}).trim();
const packageDir = join(work, "node_modules/pele");
const pkg = JSON.parse(read(packageDir, "package.json"));
assert.equal(pkg.version, "1.9.0");
const { render } = await import(pathToFileURL(join(packageDir, pkg.module)).href);
const notes = JSON.parse(read(here, "notes.json"));
const theme = read(here, "theme.css");
const models = join(work, "models");
const charts = join(work, "charts");
const items = {};
assert.deepEqual(
  readdirSync(models).sort(),
  Object.keys(notes)
    .filter((k) => k !== "History")
    .sort(),
);
function checked(dir) {
  const report = read(charts, dir, "report.md");
  assert.match(report, /## Rules that hold/);
  assert.doesNotMatch(report, / breaks|Rules not checked/);
  return report;
}
for (const [k, description] of Object.entries(notes)) {
  const history = k === "History";
  const base = history ? join(here, "history") : join(charts, k);
  const mmd = read(base, "chart.mmd");
  const focus = existsSync(join(charts, k + "-full"));
  const full = history ? read(base, "report.md") : checked(focus ? k + "-full" : k);
  const short = focus ? checked(k) : full;
  const count = (r) => r.match(/TLC reached ([\d,]+) states/)[1];
  const total = count(full);
  const [, states, arrows] = short.match(/chart draws (\d+) states and (\d+) arrows/);
  const stats =
    (focus ? "Focused run · " + count(short) + " states · " : "") +
    states +
    " labeled states · " +
    arrows +
    " arrows";
  const sources = focus ? [k, "Focus"] : [k];
  const spec = history
    ? ""
    : sources
        .flatMap((name) =>
          ["tla", "cfg"].map((ext) => {
            const file = name + "." + ext;
            return file + "\n\n" + read(models, k, file) + "\n";
          }),
        )
        .join("\n");
  const report = focus ? full + "\n## Focused run\n\n" + short : full;
  const result = render(mmd, { limit: 1_000_000, outputLimit: 8_000_000, maxEdges: 10_000 });
  const svg = result.svg.replace(/^(<svg[^>]+>)/, "$1<style>" + theme + "</style>");
  items[k] = { notes: description, mmd, svg, report, spec, total, focus, stats };
}
const viewer = join(root, "docs/verification/statecharts.html");
const template = read(viewer);
const marker = /(<script type="application\/json" id="data">)[\s\S]*?(<\/script>)/;
assert.match(template, marker);
const data = Object.entries(items)
  .map(([k, v]) => JSON.stringify(k) + ":" + JSON.stringify(v).replaceAll("<", "\\u003c"))
  .join(",\n");
const html = template
  .replace(/(github\.com\/brenorb\/granola\/tree\/)\w+/, "$1" + revision)
  .replace(/Granola [0-9a-f]{7}/, "Granola " + revision.slice(0, 7))
  .replace(marker, (_, start, end) => start + "\n{\n" + data + "\n}\n  " + end);
writeFileSync(viewer, html);
