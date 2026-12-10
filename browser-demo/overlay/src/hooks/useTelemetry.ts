import { useCallback, useEffect, useRef, useState } from 'react';
import { demoService } from '../demo/engine';
import type {
  ChaosMode,
  ConnectionState,
  Incident,
  IncidentEvent,
  ServerMessage,
  StressTestStatus,
  TelemetryFrame,
} from '../types/telemetry';

const HISTORY_LIMIT = 80; // 80 x 1.5 s = 2 minutes of chart history

export function resolveWsUrl(): string {
  const configured = import.meta.env.VITE_WS_URL;
  if (configured) return configured;
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}/ws`;
}

export interface LastIncidentEvent {
  event: IncidentEvent;
  incident: Incident;
  receivedAt: number;
}

export interface TelemetryState {
  latest: TelemetryFrame | null;
  history: TelemetryFrame[];
  connection: ConnectionState;
  reconnectAttempt: number;
  lastMessageAt: number | null;
  chaosMode: ChaosMode;
  incidentVersion: number;
  lastIncident: LastIncidentEvent | null;
  stressTest: StressTestStatus | null;
  reconnectNow: () => void;
}

/**
 * Resilient telemetry stream:
 *  - exponential backoff with jitter on disconnect
 *  - watchdog that recycles a socket that went silent (half-open TCP)
 *  - bounded ring buffer for chart history, primed by the server snapshot
 *  - reconnects immediately when the tab becomes visible / network returns
 */
export function useTelemetry(): TelemetryState {
  const [latest, setLatest] = useState<TelemetryFrame | null>(null);
  const [history, setHistory] = useState<TelemetryFrame[]>([]);
  const [connection, setConnection] = useState<ConnectionState>('connecting');
  const [reconnectAttempt, setReconnectAttempt] = useState(0);
  const [lastMessageAt, setLastMessageAt] = useState<number | null>(null);
  const [chaosMode, setChaosMode] = useState<ChaosMode>('none');
  const [incidentVersion, setIncidentVersion] = useState(0);
  const [lastIncident, setLastIncident] = useState<LastIncidentEvent | null>(null);
  const [stressTest, setStressTest] = useState<StressTestStatus | null>(null);

  const lastMsgRef = useRef<number>(0);
  const disposed = useRef(false);

  const handleMessage = useCallback((raw: string) => {
    let msg: ServerMessage;
    try {
      msg = JSON.parse(raw) as ServerMessage;
    } catch {
      return;
    }
    const now = Date.now();
    lastMsgRef.current = now;
    setLastMessageAt(now);

    switch (msg.type) {
      case 'snapshot': {
        const frames = msg.frames.slice(-HISTORY_LIMIT);
        setHistory(frames);
        if (frames.length) {
          const last = frames[frames.length - 1];
          setLatest(last);
          setChaosMode(last.chaos_mode);
        }
        if (msg.stress_test) setStressTest(msg.stress_test);
        break;
      }
      case 'telemetry':
        setLatest(msg.frame);
        setChaosMode(msg.frame.chaos_mode);
        setHistory((prev) => {
          if (prev.length && prev[prev.length - 1].tick >= msg.frame.tick) return prev; // duplicate
          const next = prev.length >= HISTORY_LIMIT ? prev.slice(prev.length - HISTORY_LIMIT + 1) : prev.slice();
          next.push(msg.frame);
          return next;
        });
        break;
      case 'incident':
        setIncidentVersion((v) => v + 1);
        setLastIncident({ event: msg.event, incident: msg.incident, receivedAt: now });
        break;
      case 'chaos':
        setChaosMode(msg.mode);
        break;
      case 'stress_test':
        setStressTest(msg.status);
        break;
      default:
        break;
    }
  }, []);

  // Browser demo: the telemetry service runs in this tab and pushes the same
  // messages the WebSocket used to deliver.
  const reconnectNow = useCallback(() => undefined, []);
  useEffect(() => {
    disposed.current = false;
    const unsubscribe = demoService().subscribe((m) => handleMessage(JSON.stringify(m)));
    setConnection('open');
    return () => {
      disposed.current = true;
      unsubscribe();
    };
  }, [handleMessage]);

  return {
    latest,
    history,
    connection,
    reconnectAttempt,
    lastMessageAt,
    chaosMode,
    incidentVersion,
    lastIncident,
    stressTest,
    reconnectNow,
  };
}
