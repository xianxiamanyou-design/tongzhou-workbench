export type PageEventCallbacks = {
  onOpen?: () => void;
  onError?: () => void;
  onMessage?: (event: MessageEvent) => void;
  onRefresh?: (event: MessageEvent) => void;
};

type PageEventSource = {
  addEventListener(type: string, listener: EventListener): void;
  removeEventListener(type: string, listener: EventListener): void;
  close(): void;
};
type PageLifecycleTarget = {
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
};
export type PageEventEnvironment = {
  document: PageLifecycleTarget & { readonly visibilityState: string };
  window: PageLifecycleTarget;
  createEventSource: (url: string) => PageEventSource;
};
type Subscription = { callbacks: PageEventCallbacks; active: boolean; detach?: () => void };
type Stream = { subscriptions: Set<Subscription>; source?: PageEventSource };

/** Share connections within this page, releasing HTTP connections while it is hidden. */
export function createPageEventSubscriptions(environment: PageEventEnvironment) {
  const streams = new Map<string, Stream>();
  let pageHidden = false;
  const visible = () => !pageHidden && environment.document.visibilityState === 'visible';

  function attach(stream: Stream, subscription: Subscription) {
    const source = stream.source!;
    const current = () => subscription.active && stream.source === source;
    const { callbacks } = subscription;
    const handlers: [string, EventListener][] = [
      ['open', () => { if (current()) callbacks.onOpen?.(); }],
      ['error', () => { if (current()) callbacks.onError?.(); }],
      ['message', event => { if (current()) callbacks.onMessage?.(event as MessageEvent); }],
      ['refresh', event => { if (current()) callbacks.onRefresh?.(event as MessageEvent); }],
    ];
    for (const [type, handler] of handlers) source.addEventListener(type, handler);
    subscription.detach = () => {
      for (const [type, handler] of handlers) source.removeEventListener(type, handler);
      subscription.detach = undefined;
    };
  }
  function close(stream: Stream) {
    const source = stream.source;
    // Retire the source before detaching; queued events from it cannot reach a new session.
    stream.source = undefined;
    for (const subscription of stream.subscriptions) subscription.detach?.();
    source?.close();
  }
  function open(url: string, stream: Stream) {
    if (stream.source || !visible()) return;
    stream.source = environment.createEventSource(url);
    for (const subscription of stream.subscriptions) attach(stream, subscription);
  }
  function sync() {
    for (const [url, stream] of streams) {
      if (visible()) open(url, stream);
      else close(stream);
    }
  }
  const pageHide = () => { pageHidden = true; sync(); };
  const pageShow = () => { pageHidden = false; sync(); };
  function listen() {
    environment.document.addEventListener('visibilitychange', sync);
    environment.window.addEventListener('pagehide', pageHide);
    environment.window.addEventListener('pageshow', pageShow);
  }
  function unlisten() {
    environment.document.removeEventListener('visibilitychange', sync);
    environment.window.removeEventListener('pagehide', pageHide);
    environment.window.removeEventListener('pageshow', pageShow);
    pageHidden = false;
  }

  return function subscribe(url: string, callbacks: PageEventCallbacks): () => void {
    if (!streams.size) listen();
    let stream = streams.get(url);
    if (!stream) {
      stream = { subscriptions: new Set() };
      streams.set(url, stream);
    }
    const subscription: Subscription = { callbacks, active: true };
    stream.subscriptions.add(subscription);
    try {
      if (stream.source) attach(stream, subscription);
      else open(url, stream);
    } catch (error) {
      subscription.active = false;
      subscription.detach?.();
      stream.subscriptions.delete(subscription);
      if (!stream.subscriptions.size) { close(stream); streams.delete(url); }
      if (!streams.size) unlisten();
      throw error;
    }
    return () => {
      if (!subscription.active) return;
      subscription.active = false;
      subscription.detach?.();
      stream.subscriptions.delete(subscription);
      if (stream.subscriptions.size) return;
      close(stream);
      streams.delete(url);
      if (!streams.size) unlisten();
    };
  };
}

let pageSubscriptions: ReturnType<typeof createPageEventSubscriptions> | undefined;
export function subscribePageEvents(url: string, callbacks: PageEventCallbacks): () => void {
  pageSubscriptions ??= createPageEventSubscriptions({
    document, window, createEventSource: address => new EventSource(address),
  });
  return pageSubscriptions(url, callbacks);
}
