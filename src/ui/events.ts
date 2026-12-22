// Live exchange events from GET /api/events. One EventSource is shared by every
// screen that listens and closed when the last one leaves. While it is
// connected, screens reload on events instead of polling; when it drops, they
// fall back to polling until the browser reconnects.

import { useEffect, useRef, useState } from 'react';
import type { ExchangeEvent } from '../core/exchange/watch.ts';
import { apiPath } from './mode.ts';

type Listener = (event: ExchangeEvent) => void;
type StatusListener = (live: boolean) => void;

const listeners = new Set<Listener>();
const statusListeners = new Set<StatusListener>();
const RETRY_MS = 10_000;
let source: EventSource | undefined;
let retry: ReturnType<typeof setTimeout> | undefined;
let live = false;

function setLive(value: boolean) {
  if (live === value) return;
  live = value;
  for (const l of statusListeners) l(value);
}

function open() {
  if (source || typeof EventSource === 'undefined') return;
  source = new EventSource(apiPath('/api/events'));
  source.addEventListener('ready', () => setLive(true));
  source.onmessage = (message) => {
    let event: ExchangeEvent;
    try {
      event = JSON.parse(message.data as string) as ExchangeEvent;
    } catch {
      return;
    }
    for (const l of listeners) l(event);
  };
  // The browser reconnects by itself (after the server's retry hint); until then, poll.
  // It gives up for good on an error answer, such as a remote hub that is down: open anew then.
  source.onerror = () => {
    setLive(false);
    if (source?.readyState !== EventSource.CLOSED) return;
    source = undefined;
    clearTimeout(retry);
    retry = setTimeout(() => {
      if (listeners.size || statusListeners.size) open();
    }, RETRY_MS);
  };
}

function close() {
  if (listeners.size || statusListeners.size) return;
  clearTimeout(retry);
  source?.close();
  source = undefined;
  setLive(false);
}

/**
 * Calls `onEvent` for each exchange event while the component is mounted.
 * Returns whether the stream is connected, so the caller can poll when it is not.
 */
export function useExchangeEvents(onEvent: Listener): boolean {
  const latest = useRef(onEvent);
  latest.current = onEvent;
  const [connected, setConnected] = useState(live);
  useEffect(() => {
    const listener: Listener = (e) => latest.current(e);
    const status: StatusListener = (value) => setConnected(value);
    listeners.add(listener);
    statusListeners.add(status);
    open();
    setConnected(live);
    return () => {
      listeners.delete(listener);
      statusListeners.delete(status);
      close();
    };
  }, []);
  return connected;
}

/**
 * Runs `load` every `everyMs` while the page is visible; every `liveMs` instead
 * while events are live (participants' status and "last seen" age with time).
 */
export function usePolling(load: () => void, everyMs: number, live: boolean, liveMs = 60_000) {
  const latest = useRef(load);
  latest.current = load;
  useEffect(() => {
    const timer = setInterval(
      () => {
        if (document.visibilityState === 'visible') latest.current();
      },
      live ? liveMs : everyMs,
    );
    return () => clearInterval(timer);
  }, [everyMs, live, liveMs]);
}
