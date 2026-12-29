// @vitest-environment node
import { readdirSync, readFileSync } from "node:fs";
import { parseSync, Visitor } from "vite";
import { expect, it } from "vitest";

// Restrict direct access to browser APIs to the reviewed adapters. This is a
// syntactic check. Data passed through those adapters still needs review.
const adapters = new Map([
  ["console", []],
  ["localStorage", []],
  ["sessionStorage", []],
  ["sendBeacon", []],
  ["XMLHttpRequest", []],
  ["fetch", ["src/cashu/request.ts", "src/nostr/inbox-relay.ts"]],
  ["indexedDB", ["src/storage/wallet-repository.ts"]],
  ["WebSocket", ["src/nostr/bounded-websocket.ts", "src/nostr/bounded-pool.ts", "src/cashu/proof-subscription.ts"]]
]);

function violations(file, source) {
  const { program, errors } = parseSync(file, source);
  if (errors.length) return [`${file} failed to parse`];
  const issues = new Set();
  function report(node, name) {
    // Never echo the source line or the value of a logged argument.
    const line = source.slice(0, node.start).split("\n").length;
    issues.add(`${file}:${line} restricted use of ${name}`);
  }
  function check(node, name) {
    const allowed = adapters.get(name);
    if (allowed && !allowed.includes(file)) report(node, name);
  }
  // A recovery port may declare and invoke its own fetch method. Keep bare
  // references, browser globals and destructuring subject to review.
  const names = new WeakSet();
  function declaration(node) {
    if (!node.computed) names.add(node.key);
  }
  new Visitor({
    DebuggerStatement(node) { report(node, "debugger"); },
    TSPropertySignature: declaration,
    TSMethodSignature: declaration,
    MethodDefinition: declaration,
    TSTypeQuery(node) { names.add(node.exprName); },
    Property(node) {
      if (node.method) declaration(node);
    },
    Identifier(node) {
      if (!names.has(node)) check(node, node.name);
    },
    MemberExpression(node) {
      if (!node.computed && node.property.name === "fetch" &&
          node.object.type === "Identifier" && !["window", "self", "globalThis"].includes(node.object.name)) {
        names.add(node.property);
      }
      if (node.computed) check(node.property, node.property.value);
    }
  }).visit(program);
  return [...issues];
}

it("flags direct access and aliases without printing payloads or matching comments", () => {
  const file = "src/example.ts";
  const issues = violations(file, [
    "// console.log()",
    "const label: string = 'fetch';",
    "window['console']?.log('sentinel');",
    "const send = navigator.sendBeacon;",
    "const { localStorage } = window;",
    "globalThis.fetch('/');",
    "debugger;"
  ].join("\n"));
  expect(issues).toEqual(["console", "sendBeacon", "localStorage", "fetch", "debugger"]
    .map((name, index) => `${file}:${index + 3} restricted use of ${name}`));
});

it("permits recovery through injected ports and reviewed adapters", () => {
  const file = "src/storage/recovery.ts";
  expect(violations(file, `
    interface RecoveryPort { fetch(): Promise<void>; indexedDB?: boolean }
    type Request = typeof fetch;
    async function restore(driver: RecoveryPort) { await driver.fetch(); }
  `)).toEqual([]);
  expect(violations("src/storage/wallet-repository.ts", "indexedDB.open('wallet')")).toEqual([]);
  expect(violations("src/cashu/request.ts", "fetch(url)")).toEqual([]);
  for (const source of ["fetch(url)", "window.fetch(url)", "self.fetch(url)", "globalThis['fetch'](url)",
      "indexedDB.open('wallet')", "const {fetch: send} = window"]) {
    expect(violations(file, source)).toHaveLength(1);
  }
});

it("keeps logs, storage and network access within the browser privacy policy", () => {
  const files = readdirSync("src", { recursive: true })
    .filter(path => /\.[cm]?[jt]sx?$/.test(path) && !/\.(test|spec)\./.test(path))
    .map(path => "src/" + path.replaceAll("\\", "/"));
  expect(files).toContain("src/main.ts");
  expect(files.flatMap(file => violations(file, readFileSync(file, "utf8")))).toEqual([]);
});
