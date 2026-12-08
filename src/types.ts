export type Severity = 'info' | 'warning' | 'critical';

/** A state observation: "this thing is ok / not ok right now". Drives down/recovered alerts. */
export interface Observation {
  key: string;          // stable id, e.g. "http:api" or "disk:/"
  ok: boolean;
  severity?: Severity;  // severity when not ok (default critical)
  title: string;        // short human text, e.g. "api is down"
  detail?: string;      // extra lines
  value?: string;       // current reading for /status, e.g. "212ms" or "81%"
  host?: string;        // which machine (set by remote agents)
  failuresBeforeAlert?: number; // override the global setting for this check
}

/** A one-shot event: a log line, an error posted by an app. Rate limited, never "recovers". */
export interface EventInput {
  key: string;
  severity: Severity;
  title: string;
  detail?: string;
  host?: string;
}

export interface Sink {
  observe(o: Observation): void;
  event(e: EventInput): void;
}
