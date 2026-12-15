/** Stands in for the browser's EventSource, for tests of streams. */
export class FakeEventSource {
  static instances: FakeEventSource[] = [];
  /** Called for each new one, e.g. by a test that plays the server. */
  static onNew: (source: FakeEventSource) => void = () => {};

  /** 0 while connecting (the browser would try again by itself), 2 once the server refused. */
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  closed = false;
  private listeners = new Map<string, ((event: { data?: string }) => void)[]>();

  constructor(public url: string) {
    FakeEventSource.instances.push(this);
    FakeEventSource.onNew(this);
  }

  static reset() {
    FakeEventSource.instances = [];
    FakeEventSource.onNew = () => {};
  }

  addEventListener(type: string, handler: (event: { data?: string }) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), handler]);
  }

  close() {
    this.closed = true;
  }

  // --- what the server / network does ---
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  message(data: unknown) {
    this.onmessage?.({ data: JSON.stringify(data) });
  }
  emit(type: string, data?: unknown) {
    for (const handler of this.listeners.get(type) ?? []) {
      handler(data === undefined ? {} : { data: JSON.stringify(data) });
    }
  }
  /** An HTTP error, or an answer that is no event stream: the browser gives up, and does not say why. */
  refuse() {
    this.readyState = 2;
    this.emit("error");
  }
}
