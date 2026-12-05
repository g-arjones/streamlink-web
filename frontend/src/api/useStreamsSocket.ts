import { useCallback, useEffect, useState } from "react";
import type { StreamView, WsEvent } from "./types";

export interface StreamsSocketState {
  streams: StreamView[];
  connected: boolean;
  initialized: boolean;
  error: string | null;
  upsertStream: (stream: StreamView) => void;
}

const INITIAL_RECONNECT_DELAY_MS = 1000;
const MAX_RECONNECT_DELAY_MS = 15000;

function getWebSocketUrl(): string {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}/ws`;
}

function applyWsEvent(prev: StreamView[], event: WsEvent): StreamView[] {
  switch (event.type) {
    case "snapshot":
      return event.streams;
    case "stream_updated": {
      const idx = prev.findIndex((item) => item.id === event.stream.id);
      if (idx === -1) {
        return [...prev, event.stream];
      }
      return prev.map((item, i) => (i === idx ? event.stream : item));
    }
    case "stream_deleted":
      return prev.filter((item) => item.id !== event.stream_id);
    default:
      return prev;
  }
}

export function useStreamsSocket(): StreamsSocketState {
  const [streams, setStreams] = useState<StreamView[]>([]);
  const [connected, setConnected] = useState(false);
  const [initialized, setInitialized] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let disposed = false;
    let attempt = 0;
    let socket: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const connect = () => {
      if (disposed) {
        return;
      }

      const ws = new WebSocket(getWebSocketUrl());
      socket = ws;

      ws.onopen = () => {
        if (disposed || socket !== ws) {
          return;
        }
        attempt = 0;
        setConnected(true);
        setError(null);
      };

      ws.onmessage = (messageEvent) => {
        if (disposed || socket !== ws) {
          return;
        }
        try {
          const parsed = JSON.parse(String(messageEvent.data)) as WsEvent;
          setStreams((prev) => applyWsEvent(prev, parsed));
          if (parsed.type === "snapshot") {
            setInitialized(true);
          }
        } catch {
          setError("Received malformed WebSocket payload");
        }
      };

      ws.onerror = () => {
        if (disposed || socket !== ws) {
          return;
        }
        setError("WebSocket connection error");
      };

      ws.onclose = () => {
        if (disposed || socket !== ws) {
          return;
        }
        setConnected(false);
        setError((prev) => prev ?? "WebSocket disconnected");
        const delay = Math.min(INITIAL_RECONNECT_DELAY_MS * 2 ** attempt, MAX_RECONNECT_DELAY_MS);
        attempt += 1;
        reconnectTimer = setTimeout(connect, delay);
      };
    };

    connect();

    return () => {
      disposed = true;
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
      }
      if (socket !== null) {
        socket.onopen = null;
        socket.onmessage = null;
        socket.onerror = null;
        socket.onclose = null;
        socket.close();
      }
    };
  }, []);

  const upsertStream = useCallback((stream: StreamView) => {
    setStreams((prev) => applyWsEvent(prev, { type: "stream_updated", stream }));
  }, []);

  return { streams, connected, initialized, error, upsertStream };
}
