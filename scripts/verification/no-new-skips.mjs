// Only used for full runs. Vitest reports tests excluded by a local filter as skipped.
export default class NoNewSkips {
  onTestRunEnd(modules) {
    const legacy = new Set([
      "recomputes transcript and pending hashes and rejects unrelated message choreography",
      "binds settlement to session acknowledgement, keys, locktimes, and session timestamps",
      "binds reservation proposal and abort evidence to the authenticated transcript"
    ]);
    for (const file of modules) {
      for (const test of file.children.allTests("skipped")) {
        if (file.relativeModuleId === "src/storage/trade-session.test.ts" && legacy.delete(test.name)) continue;
        throw new Error(`Unexpected skipped test in ${file.relativeModuleId} at line ${test.location?.line ?? "unknown"}`);
      }
    }
  }
}
