/** In-memory browser event semantics; no network connections. */
export class TestWebSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: TestWebSocket[] = [];
  static autoOpen = true;
  static failConstruction = false;
  static script: ((socket: TestWebSocket, message: unknown[]) => void) | undefined;
  readyState = 0;
  closeCode: number | undefined;
  readonly url: string;
  private readonly handlers = new Map<string, EventListener>();
  constructor(url: string | URL) {
    super();
    if (TestWebSocket.failConstruction) throw new Error("offline socket construction failure");
    this.url = String(url);
    TestWebSocket.instances.push(this);
    if (TestWebSocket.autoOpen) queueMicrotask(() => this.open());
  }
  private handler(type: string, value: EventListener | null): void {
    const previous = this.handlers.get(type);
    if (previous) this.removeEventListener(type, previous);
    if (value) { this.handlers.set(type, value); this.addEventListener(type, value); }
    else this.handlers.delete(type);
  }
  set onopen(value: EventListener | null) { this.handler("open", value); }
  set onclose(value: EventListener | null) { this.handler("close", value); }
  set onmessage(value: EventListener | null) { this.handler("message", value); }
  set onerror(value: EventListener | null) { this.handler("error", value); }
  open(): void { if (this.readyState === 0) { this.readyState = 1; this.dispatchEvent(new Event("open")); } }
  message(data: unknown): void { this.dispatchEvent(new MessageEvent("message", { data })); }
  send(value: string): void { TestWebSocket.script?.(this, JSON.parse(value)); }
  close(code = 1000, reason = ""): void {
    if (code !== 1000 && (code < 3000 || code > 4999)) throw new Error("Invalid browser close code");
    if (this.readyState === 3) return;
    this.closeCode = code; this.readyState = 3;
    this.dispatchEvent(new CloseEvent("close", { code, reason, wasClean: true }));
  }
  static reset(): void {
    for (const socket of this.instances) socket.close();
    this.instances = []; this.script = undefined; this.autoOpen = true; this.failConstruction = false;
  }
}
