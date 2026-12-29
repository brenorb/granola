// Run TLC on every tracked model, then draw a smaller graph only when needed.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const here = import.meta.dirname;
const root = resolve(here, "../../..");
const { PSTACK_STATECHART, TLA2TOOLS } = process.env;
if (!PSTACK_STATECHART || !TLA2TOOLS) throw new Error("Set PSTACK_STATECHART and TLA2TOOLS first");
if (
  createHash("sha256").update(readFileSync(TLA2TOOLS)).digest("hex") !==
  "936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88"
)
  throw new Error("Expected the official TLC 1.7.4 release jar");

const work = mkdtempSync(join(tmpdir(), "granola-statecharts-"));
console.log("Statechart workspace", work);
const models = join(work, "models");
const charts = join(work, "charts");
mkdirSync(charts);

// Each Focus module imports the original model and selects existing actions.
// Never use focused results in place of the complete invariant check.
const selected = {
  Orders: "StartPublish RelayAccepts RecordAck PublishFails Commit Cancel ReadSnapshot",
  Browser: "RequestRefresh StartRead EndRead",
  Transport: "Probe ProbeAges Start AuthFails Connect Stop CloseUnexpectedly",
  Settlement:
    "Propose StageReserve OfferLockReady Accept PaymentLockReady SendPayment StartPaymentClaim ObservePaymentSpent StartOfferClaim ObserveOfferSpent StageFill ConfirmPublicFill CompleteDirect",
};
function run(spec, out, view) {
  execFileSync(
    process.execPath,
    [PSTACK_STATECHART, spec, "--out", join(charts, out), ...(view ? ["--view", view] : [])],
    { stdio: "inherit" },
  );
}
const sources = execFileSync("git", ["ls-files", "-z", "*.tla"], { cwd: root, encoding: "utf8" })
  .split("\0")
  .filter(Boolean);
if (!sources.length) throw new Error("No tracked models");
for (const file of sources) {
  const name = basename(file, ".tla");
  const dir = join(models, name);
  mkdirSync(dir, { recursive: true });
  const src = join(root, dirname(file));
  for (const ext of ["tla", "cfg"]) copyFileSync(join(src, name + "." + ext), join(dir, name + "." + ext));
  const view = join(dir, "view.mjs");
  const source = [
    join(here, "views", name + ".mjs"),
    join(src, name + ".view.mjs"),
    join(src, "view.mjs"),
  ].find((f) => existsSync(f));
  if (!source) throw new Error("Missing view for " + name);
  const url = pathToFileURL(source).href;
  writeFileSync(
    view,
    [
      "import { state } from " + JSON.stringify(url) + ";",
      "export { state, step, title } from " + JSON.stringify(url) + ";",
      "import { colors, phase } from " + JSON.stringify(pathToFileURL(join(here, "colors.mjs")).href) + ";",
      "export { colors };",
      "export const group = vars => phase(state(vars));",
    ].join("\n"),
  );
  const spec = join(dir, name + ".tla");
  if (!Object.hasOwn(selected, name)) {
    run(spec, name, view);
    continue;
  }
  run(spec, name + "-full");
  const cfg = readFileSync(join(dir, name + ".cfg"), "utf8");
  if (!/^NEXT Next$/m.test(cfg)) throw new Error("Review focus configuration for " + name);
  writeFileSync(join(dir, "Focus.cfg"), cfg.replace(/^NEXT Next$/m, "NEXT FocusedNext"));
  const actions = selected[name].split(" ").join(" \\/ ");
  writeFileSync(
    join(dir, "Focus.tla"),
    "---- MODULE Focus ----\nEXTENDS " + name + "\nFocusedNext == " + actions + "\n====\n",
  );
  run(join(dir, "Focus.tla"), name, view);
}
console.log("Completed all models in", work);
