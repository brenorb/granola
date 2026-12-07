// Real Chrome + native IndexedDB/Web Locks, isolated from external services.
// Fixtures are synthetic and cannot be spent. Never capture browser payloads.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile as execFileCallback } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFile = promisify(execFileCallback);
const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const scratch = await mkdtemp(join(tmpdir(), "granola-migration-e2e-"));
const output = process.env.GRANOLA_MIGRATION_OUTPUT ?? join(scratch, "result.json");
// Immutable main revision whose plaintext client reproduces the rollout bug.
const base = process.env.GRANOLA_MIGRATION_BASE_REF ?? "efa0c86fc1a2a28532d80dd232f59eac4543e86d";
const candidate = process.env.GRANOLA_MIGRATION_HEAD_REF;
const git = async (...args) => (await execFile("git", args, { cwd: repo })).stdout.trim();
const report = { test: "real-browser-wallet-migration", base: await git("rev-parse", `${base}^{commit}`),
  head: await git("rev-parse", `${candidate ?? "HEAD"}^{commit}`),
  sourceDiffSha256: createHash("sha256").update(await git("diff", "HEAD", "--", "src")).digest("hex"),
  productionCspUsed: true, externalNetworkBlocked: true, checks: [] };
const { build } = await import(createRequire(import.meta.resolve("tsx")).resolve("esbuild"));
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? "playwright");

async function bundle(label, ref) {
  let source = repo;
  if (ref) {
    source = join(scratch, label);
    await mkdir(source);
    const archive = join(scratch, `${label}.tar`);
    await git("archive", "--format=tar", `--output=${archive}`, ref, "src");
    await execFile("tar", ["-xf", archive, "-C", source]);
    await symlink(join(repo, "node_modules"), join(source, "node_modules"));
  }
  const entries = ["src/storage/wallet-repository.ts"];
  if (label === "head") entries.push("src/storage/encrypted-storage.ts", "src/storage/profile-recovery.ts");
  await build({ entryPoints: entries.map(entry => join(source, entry)),
  outbase: source, outdir: join(scratch, "assets", label), bundle: true, format: "esm", platform: "browser", logLevel: "silent" });
}
await bundle("base", base);
await bundle("head", candidate);
const html = await readFile(join(repo, "index.html"), "utf8");
const csp = /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/.exec(html)?.[1];
assert.ok(csp, "production CSP must be present");
const server = createServer(async (request, response) => {
  response.setHeader("Content-Security-Policy", csp);
  response.setHeader("Cache-Control", "no-store");
  const path = new URL(request.url, "http://localhost").pathname;
  if (path === "/") {
    response.setHeader("Content-Type", "text/html");
    response.end('<!doctype html><meta charset="utf-8"><title>Isolated migration regression</title>');
    return;
  }
  const file = resolve(scratch, `.${path}`);
  if (!file.startsWith(join(scratch, "assets") + "/")) { response.writeHead(404); response.end(); return; }
  try { response.setHeader("Content-Type", "text/javascript"); response.end(await readFile(file)); }
  catch { response.writeHead(404); response.end(); }
});
let browser;
let stage = "server";
async function check(name, operation) {
  stage = name;
  await operation();
  report.checks.push({ scenario: name, status: "passed" });
}
try {
  await new Promise((accept, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", accept); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  stage = "browser";
  browser = await chromium.launch({ channel: "chrome", headless: true });
  report.browserVersion = browser.version();
  const context = await browser.newContext({ bypassCSP: false, serviceWorkers: "block", acceptDownloads: false });
  await context.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  const oldPage = await context.newPage(), newPage = await context.newPage();
  await Promise.all([oldPage.goto(origin), newPage.goto(origin)]);
  const profile = "granola-e2e-mixed";
  await check("old-profile-upgrade", async () => {
    await oldPage.evaluate(async name => {
      const { WalletRepository, IndexedDbStorageDriver } = await import("/assets/base/src/storage/wallet-repository.js");
      const driver = new IndexedDbStorageDriver(name), wallet = new WalletRepository(driver);
      window.e2e = { driver, wallet };
      await wallet.save({ version: 1, revision: 1, pockets: [{ mintUrl: "https://mint.example", unit: "sat", proofs: [
        { amount: "1", id: "00deadbeefcafeee", secret: "synthetic-browser-credit-A", C: "02" + "11".repeat(32) }
      ] }] });
    }, profile);
    assert.deepEqual(await newPage.evaluate(async name => {
      const { WalletRepository, IndexedDbStorageDriver } = await import("/assets/head/src/storage/wallet-repository.js");
      const driver = new IndexedDbStorageDriver(name), wallet = new WalletRepository(driver);
      window.e2e = { driver, wallet };
      const state = await wallet.load();
      return { count: state.pockets.flatMap(p => p.proofs).length, locks: Boolean(navigator.locks && isSecureContext),
        encrypted: Boolean((await driver.get("granola-wallet.data.granola.wallet.v1"))?.ciphertext),
        cleaned: await driver.get("granola.wallet.v1") === undefined };
    }, profile), { count: 1, locks: true, encrypted: true, cleaned: true });
  });
  await check("interrupted-identical-cleanup", async () => {
    assert.equal(await newPage.evaluate(async () => {
      const { driver, wallet } = window.e2e;
      await driver.set("granola.wallet.v1", await wallet.load());
      return (await wallet.load()).pockets[0].proofs.length === 1 && await driver.get("granola.wallet.v1") === undefined;
    }), true);
  });
  await check("encrypted-cold-reload", async () => {
    await newPage.reload();
    assert.equal(await newPage.evaluate(async name => {
      const { WalletRepository, IndexedDbStorageDriver } = await import("/assets/head/src/storage/wallet-repository.js");
      const driver = new IndexedDbStorageDriver(name), wallet = new WalletRepository(driver);
      window.e2e = { driver, wallet };
      return (await wallet.load()).pockets[0].proofs.length;
    }, profile), 1);
  });
  await check("open-old-tab-cannot-credit", async () => {
    assert.equal(await oldPage.evaluate(async () => {
      try {
        const state = await window.e2e.wallet.load();
        await window.e2e.wallet.save({ ...state, revision: state.revision + 1 });
        return false;
      } catch { return window.e2e.driver.invalidationSignal.aborted; }
    }), true);
  });
  await check("reopened-old-client-refused", async () => {
    await oldPage.reload();
    assert.equal(await oldPage.evaluate(async name => {
      const { IndexedDbStorageDriver } = await import("/assets/base/src/storage/wallet-repository.js");
      try { await new IndexedDbStorageDriver(name).get("granola.wallet.v1"); return false; }
      catch (error) { return error.name === "VersionError"; }
    }, profile), true);
  });
  await check("divergent-credits-preserved-after-reload", async () => {
    await newPage.evaluate(async () => {
      const { driver, wallet } = window.e2e;
      const state = await wallet.load();
      const changed = structuredClone(state);
      changed.pockets[0].proofs[0].secret = "synthetic-browser-credit-B";
      await driver.set("granola.wallet.v1", changed);
    });
    await newPage.reload();
    assert.deepEqual(await newPage.evaluate(async name => {
      const { WalletRepository, IndexedDbStorageDriver } = await import("/assets/head/src/storage/wallet-repository.js");
      const { EncryptedStorageDriver } = await import("/assets/head/src/storage/encrypted-storage.js");
      const { ProfileRecoveryRepository } = await import("/assets/head/src/storage/profile-recovery.js");
      const driver = new IndexedDbStorageDriver(name), wallet = new WalletRepository(driver);
      const recovery = new ProfileRecoveryRepository(driver);
      let refused = 0;
      for (const operation of [() => wallet.load(), () => recovery.createBackup(), () => recovery.reset("RESET GRANOLA PROFILE")]) {
        try { await operation(); } catch (error) { if (error.message.includes("migration conflict")) refused++; }
      }
      const raw = await driver.get("granola.wallet.v1");
      const encrypted = await new EncryptedStorageDriver(driver, "granola-wallet").get("granola.wallet.v1");
      return { refused, rawPreserved: raw.pockets[0].proofs[0].secret === "synthetic-browser-credit-B",
        encryptedPreserved: encrypted.pockets[0].proofs[0].secret === "synthetic-browser-credit-A", live: !driver.invalidationSignal.aborted };
    }, profile), { refused: 3, rawPreserved: true, encryptedPreserved: true, live: true });
  });
  await check("native-conditional-cleanup-preserves-new-write", async () => {
    assert.deepEqual(await newPage.evaluate(async () => {
      const { IndexedDbStorageDriver } = await import("/assets/head/src/storage/wallet-repository.js");
      const driver = new IndexedDbStorageDriver("granola-e2e-conditional");
      await driver.set("legacy", { credit: "new" });
      const mismatch = await driver.deleteIfUnchanged("legacy", { credit: "old" });
      const preserved = (await driver.get("legacy")).credit === "new";
      const matched = await driver.deleteIfUnchanged("legacy", { credit: "new" });
      return { mismatch, preserved, matched, cleaned: await driver.get("legacy") === undefined };
    }), { mismatch: false, preserved: true, matched: true, cleaned: true });
  });
  await check("uncooperative-old-tab-blocks-upgrade-safely", async () => {
    assert.deepEqual(await newPage.evaluate(async () => {
      const { IndexedDbStorageDriver } = await import("/assets/head/src/storage/wallet-repository.js");
      const name = "granola-e2e-blocked-upgrade";
      const old = await new Promise((resolve, reject) => {
        const request = indexedDB.open(name, 2);
        request.onupgradeneeded = () => request.result.createObjectStore("private-wallet");
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      await new Promise((resolve, reject) => {
        const tx = old.transaction("private-wallet", "readwrite");
        tx.objectStore("private-wallet").put({ credit: "kept" }, "legacy");
        tx.oncomplete = resolve;
        tx.onabort = reject;
      });
      let notified = false, refused = false;
      old.onversionchange = () => { notified = true; };
      try { await new IndexedDbStorageDriver(name).get("legacy"); }
      catch (error) { refused = error.message.includes("upgrade is blocked"); }
      old.close();
      const kept = await new IndexedDbStorageDriver(name).get("legacy");
      return { notified, refused, preserved: kept.credit === "kept" };
    }), { notified: true, refused: true, preserved: true });
  });
  report.status = "passed";
} catch {
  report.status = "failed";
  report.checks.push({ scenario: stage, status: "failed" });
  process.exitCode = 1;
} finally {
  await browser?.close();
  if (server.listening) await new Promise(resolve => server.close(resolve));
  await writeFile(output, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ ...report, output }));
}
