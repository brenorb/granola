// jsdom has no Web Locks. Model exclusive origin-wide scheduling for browser tests.
const queues = new Map<string, Promise<unknown>>();
Object.defineProperty(navigator, "locks", { configurable: true, value: {
  request(name: string, _options: { mode: "exclusive" }, action: () => Promise<unknown>) {
    const next = (queues.get(name) ?? Promise.resolve()).then(action);
    const settled = next.catch(() => undefined);
    queues.set(name, settled);
    void settled.then(() => { if (queues.get(name) === settled) queues.delete(name); });
    return next;
  }
} });
