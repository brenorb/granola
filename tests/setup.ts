// jsdom has no Web Locks. Model shared readers and FIFO exclusive writers.
type Request = { mode: "shared" | "exclusive"; run: () => Promise<void> };
type Queue = { active: number; exclusive: boolean; pending: Request[] };
const queues = new Map<string, Queue>();
Object.defineProperty(navigator, "locks", { configurable: true, value: {
  request(name: string, options: { mode: "shared" | "exclusive" }, action: () => Promise<unknown>) {
    const queue = queues.get(name) ?? { active: 0, exclusive: false, pending: [] };
    queues.set(name, queue);
    const dispatch = () => {
      if (queue.exclusive) return;
      while (queue.pending.length) {
        const next = queue.pending[0]!;
        if (next.mode === "exclusive" && queue.active > 0) return;
        queue.pending.shift();
        queue.active++;
        queue.exclusive = next.mode === "exclusive";
        void next.run().finally(() => {
          queue.active--;
          queue.exclusive = false;
          dispatch();
          if (!queue.active && !queue.pending.length) queues.delete(name);
        });
        if (queue.exclusive) return;
      }
    };
    return new Promise((resolve, reject) => {
      queue.pending.push({ mode: options.mode, run: async () => {
        try { resolve(await action()); } catch (error) { reject(error); }
      } });
      queueMicrotask(dispatch);
    });
  }
} });
