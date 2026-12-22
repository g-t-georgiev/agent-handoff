// Exchange events as a Server-Sent Events response (Fetch API only, so Bun
// serves it and Node tests read it). Used by the app's local API
// (`/api/events`) and by the hub (`/events`, signed in).
//
//   event: ready      once, when the stream starts
//   data: <event>     one JSON ExchangeEvent per change
//   : ping            a comment every `heartbeatMs`, so proxies and idle
//                     timeouts keep the connection open

import type { ExchangeEvent, ExchangeWatcher } from './watch.ts';

/** Options of {@link eventStreamResponse}. */
export interface EventStreamOptions {
  /**
   * What the client may see of an event: the event, a narrowed copy, or undefined to skip it
   * (for example, only the channels a caller may use). Default: every event as it is.
   */
  select?: (event: ExchangeEvent) => ExchangeEvent | undefined;
  /** Ends the stream after an event this returns true for, so the client reconnects (and signs in again). */
  endOn?: (event: ExchangeEvent) => boolean;
  /** Ends the stream, e.g. the request's signal when the client goes away. */
  signal?: AbortSignal;
  /** Milliseconds between keep-alive comments (default 20 s). */
  heartbeatMs?: number;
  /** Called once when the stream ends, for whatever reason. */
  onClose?: () => void;
}

/** Streams a watcher's events to one client until it disconnects. */
export function eventStreamResponse(watcher: ExchangeWatcher, options: EventStreamOptions = {}): Response {
  const encoder = new TextEncoder();
  let stop = () => {};
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      const send = (text: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          stop();
        }
      };
      const unsubscribe = watcher.subscribe((event) => {
        const shown = options.select ? options.select(event) : event;
        if (shown) send(`data: ${JSON.stringify(shown)}\n\n`);
        if (options.endOn?.(event)) stop();
      });
      const heartbeat = setInterval(() => send(': ping\n\n'), options.heartbeatMs ?? 20_000);
      (heartbeat as { unref?: () => void }).unref?.();
      stop = () => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        unsubscribe();
        options.signal?.removeEventListener('abort', stop);
        try {
          controller.close();
        } catch {
          // Already closed by the client.
        }
        options.onClose?.();
      };
      if (options.signal?.aborted) {
        stop();
        return;
      }
      options.signal?.addEventListener('abort', stop);
      send('retry: 5000\nevent: ready\ndata: {}\n\n');
    },
    cancel() {
      stop();
    },
  });
  return new Response(body, { headers: STREAM_HEADERS });
}

const STREAM_HEADERS = {
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-cache, no-transform',
  connection: 'keep-alive',
  'x-accel-buffering': 'no',
};

/** Streams what a generator yields, one JSON value per event; undefined becomes a keep-alive comment. */
export function jsonStreamResponse(events: AsyncGenerator<unknown, void, undefined>, onClose: () => void): Response {
  const encoder = new TextEncoder();
  let open = true;
  const close = () => {
    if (open) onClose();
    open = false;
  };
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await events.next().catch(() => ({ done: true, value: undefined }));
      if (!open) return;
      if (next.done) {
        close();
        controller.close();
      } else {
        controller.enqueue(encoder.encode(next.value ? `data: ${JSON.stringify(next.value)}\n\n` : ': ping\n\n'));
      }
    },
    cancel() {
      close();
      void events.return();
    },
  });
  return new Response(body, { headers: STREAM_HEADERS });
}
