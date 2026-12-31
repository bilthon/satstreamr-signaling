import { createServer } from 'http';
import { AddressInfo } from 'net';
import { createUsageReporter, usageEvent, FinishedSession } from '../src/usage-stats';

const session: FinishedSession & Record<string, unknown> = {
  createdAtMs: 1, endedAtMs: 2, sessionId: 'abc123', mintUrl: 'https://mint.test',
  durationMs: 400_000, viewerPresentDurationMs: 200_000, viewerJoinCount: 1, relayAnswerCount: 1, rejoinCount: 0,
  rateSatsPerInterval: 2, intervalSeconds: 10, freeSeconds: 15, endedReason: 'explicit_end_session',
};

test('reports ranges and settings without identifying data', () => {
  expect(usageEvent(session)).toEqual({ name: 'session-connected', data: {
    duration: '1-5 min', rate: 2, interval: 10, free: 15, reconnected: 'no', ended: 'left' } });
});

test('separates sessions without a viewer and viewers that never connected', () => {
  expect(usageEvent({ ...session, viewerJoinCount: 0 })).toMatchObject({ name: 'session-no-viewer', data: { duration: '5-15 min' } });
  expect(usageEvent({ ...session, relayAnswerCount: 0, endedReason: 'grace_expired_all_peers' }))
    .toMatchObject({ name: 'session-not-connected', data: { ended: 'disconnected' } });
});

test.each(['my secret', -1, 1.5, 1e9, NaN, null, {}])('does not forward an arbitrary client rate (%p)', rate => {
  expect(usageEvent({ ...session, rateSatsPerInterval: rate }).data.rate).toBe('other');
});

test('sends one event and survives failures', async () => {
  const bodies: any[] = [];
  const server = createServer((req, res) => {
    let raw = ''; req.on('data', d => { raw += d; }); req.on('end', () => { bodies.push(JSON.parse(raw)); res.statusCode = 500; res.end(); });
  }).listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const reporter = createUsageReporter(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, 'site');
  reporter.report(session);
  await reporter.flush(2_000);
  expect(bodies).toHaveLength(1);
  expect(bodies[0].payload).toMatchObject({ website: 'site', name: 'session-connected' });
  expect(JSON.stringify(bodies)).not.toMatch(/abc123|mint\.test/);
  await new Promise(resolve => server.close(resolve));
  reporter.report(session);
  await reporter.flush(2_000);
});

test('stays off unless both settings are present', async () => {
  const spy = jest.spyOn(globalThis, 'fetch');
  createUsageReporter(undefined, 'site').report(session);
  createUsageReporter('http://127.0.0.1:1', undefined).report(session);
  expect(spy).not.toHaveBeenCalled();
  spy.mockRestore();
});
