/**
 * Optional, anonymous usage statistics. One event per finished session goes to the operator's
 * Umami. It never includes session or peer ids, addresses, mints, tokens or exact times.
 */
export type Outcome = 'connected' | 'not-connected' | 'no-viewer';

export interface FinishedSession {
  durationMs: number;
  viewerPresentDurationMs: number;
  viewerJoinCount: number;
  relayAnswerCount: number;
  rejoinCount: number;
  rateSatsPerInterval: unknown;
  intervalSeconds: unknown;
  freeSeconds: number;
  endedReason: string;
}

const MINUTE = 60_000;
const DURATIONS: Array<[number, string]> = [
  [MINUTE, 'under 1 min'], [5 * MINUTE, '1-5 min'], [15 * MINUTE, '5-15 min'],
  [30 * MINUTE, '15-30 min'], [60 * MINUTE, '30-60 min'],
];

function durationRange(ms: number): string {
  return DURATIONS.find(([limit]) => ms < limit)?.[1] ?? 'over 60 min';
}

/** Clients choose these values, so anything unexpected is reported as "other". */
function setting(value: unknown): number | 'other' {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 100_000 ? value : 'other';
}

export function usageEvent(session: FinishedSession): { name: string; data: Record<string, string | number> } {
  const outcome: Outcome = session.viewerJoinCount === 0 ? 'no-viewer'
    : session.relayAnswerCount === 0 ? 'not-connected' : 'connected';
  return {
    name: `session-${outcome}`,
    data: {
      duration: durationRange(outcome === 'connected' ? session.viewerPresentDurationMs : session.durationMs),
      rate: setting(session.rateSatsPerInterval),
      interval: setting(session.intervalSeconds),
      free: setting(session.freeSeconds),
      reconnected: session.rejoinCount > 0 ? 'yes' : 'no',
      ended: session.endedReason === 'explicit_end_session' ? 'left'
        : session.endedReason === 'server_shutdown' ? 'server restart' : 'disconnected',
    },
  };
}

const MAX_PENDING = 20;

/** Statistics must never delay or break a session: failures are ignored and a slow server is skipped. */
export function createUsageReporter(url: string | undefined, website: string | undefined) {
  const pending = new Set<Promise<void>>();
  return {
    report(session: FinishedSession): void {
      if (!url || !website || pending.size >= MAX_PENDING) return;
      const { name, data } = usageEvent(session);
      const request = (async () => {
        try {
          const response = await fetch(`${url.replace(/\/+$/, '')}/api/send`, {
            method: 'POST',
            // Umami ignores requests without a browser-like agent.
            headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) SatstreamrSignaling/1.0' },
            body: JSON.stringify({ type: 'event', payload: { website, hostname: 'signaling', url: '/session', name, data } }),
            signal: AbortSignal.timeout(5_000),
          });
          await response.arrayBuffer();
        } catch { /* Losing a statistic is acceptable. */ }
      })();
      pending.add(request);
      void request.then(() => pending.delete(request));
    },
    async flush(timeoutMs: number): Promise<void> {
      if (!pending.size) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([Promise.all(pending), new Promise(resolve => { timer = setTimeout(resolve, timeoutMs); })]);
      clearTimeout(timer);
    },
  };
}
