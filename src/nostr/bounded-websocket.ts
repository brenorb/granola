import { ResourceLimitError, boundedTextBytes } from "../core/resource-limits.js";
import { checkJsonWork } from "../core/http-budget.js";

export interface RelayWireLimits {
  frameBytes: number;
  windowBytes: number;
  windowFrames: number;
  windowMs: number;
  sockets: number;
  connectTimeoutMs: number;
}
export const RELAY_WIRE_LIMITS: Readonly<RelayWireLimits> = Object.freeze({
  frameBytes: 64 * 1024, windowBytes: 8 * 1024 * 1024, windowFrames: 4096, windowMs: 10_000, sockets: 64, connectTimeoutMs: 8000
});

/** Shared across public/private relay and mint connections, before SDK JSON parsing. */
export class RelayWireBudget {
  private active = 0;
  private windowStart = 0;
  private bytes = 0;
  private frames = 0;
  constructor(private readonly now: () => number = () => performance.now(), private readonly limits = RELAY_WIRE_LIMITS) {}

  open(): () => void {
    if (this.active >= this.limits.sockets) throw new ResourceLimitError();
    this.active++;
    let released = false;
    return () => { if (!released) { released = true; this.active--; } };
  }

  accept(data: unknown): boolean {
    const now = this.now();
    if (now - this.windowStart >= this.limits.windowMs) {
      this.windowStart = now; this.bytes = 0; this.frames = 0;
    }
    if (this.frames >= this.limits.windowFrames) return false;
    this.frames++;
    if (typeof data !== "string") return false;
    let bytes: number;
    try { bytes = boundedTextBytes(data, this.limits.frameBytes); } catch { return false; }
    if (this.bytes + bytes > this.limits.windowBytes) return false;
    this.bytes += bytes;
    try { checkJsonWork(data); } catch { return false; }
    return true;
  }

  get connectTimeoutMs(): number { return this.limits.connectTimeoutMs; }
}

const sharedBudget = new RelayWireBudget();

export function boundedWebSocketImplementation(Base = globalThis.WebSocket, budget = sharedBudget): typeof WebSocket {
  if (!Base) throw new ResourceLimitError();
  return class BoundedWebSocket extends Base {
    constructor(url: string | URL, protocols?: string | string[]) {
      const release = budget.open();
      try { super(url, protocols); } catch (error) { release(); throw error; }
      let stopped = false;
      const timer = setTimeout(() => {
        stopped = true;
        this.close(4008, "Relay connection timed out");
      }, budget.connectTimeoutMs);
      this.addEventListener("close", () => { stopped = true; clearTimeout(timer); release(); }, { once: true });
      this.addEventListener("open", event => {
        clearTimeout(timer);
        if (stopped) { event.stopImmediatePropagation(); this.close(4008, "Relay connection timed out"); }
      });
      this.addEventListener("message", event => {
        if (stopped) { event.stopImmediatePropagation(); return; }
        if (!budget.accept(event.data)) {
          stopped = true;
          event.stopImmediatePropagation();
          this.close(4009, "Relay input limit reached");
        }
      });
    }
  };
}
