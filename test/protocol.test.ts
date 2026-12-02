import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import { WebSocket } from 'ws';
import { ChildProcess, spawn } from 'child_process';
import * as path from 'path';

const SERVER_URL = 'ws://localhost:8080';
const DIST_SERVER = path.resolve(__dirname, '../dist/server.js');

let serverProcess: ChildProcess;
let stdout = '';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const inbox = new WeakMap<WebSocket, Array<Record<string, unknown>>>();
const waiters = new WeakMap<WebSocket, Array<(message: Record<string, unknown>) => void>>();

function track(ws: WebSocket): void {
  if (inbox.has(ws)) return;
  inbox.set(ws, []);
  waiters.set(ws, []);
  ws.on('message', (data) => {
    const message = JSON.parse(data.toString()) as Record<string, unknown>;
    const pending = waiters.get(ws);
    const resolve = pending?.shift();
    if (resolve) {
      resolve(message);
      return;
    }
    inbox.get(ws)?.push(message);
  });
}

function connect(): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(SERVER_URL);
    ws.once('open', () => {
      track(ws);
      resolve(ws);
    });
    ws.once('error', reject);
  });
}

function nextMessage(ws: WebSocket): Promise<Record<string, unknown>> {
  track(ws);
  const queued = inbox.get(ws)?.shift();
  if (queued) return Promise.resolve(queued);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timeout waiting for message')), 5000);
    waiters.get(ws)?.push((message) => {
      clearTimeout(timer);
      resolve(message);
    });
    ws.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function send(ws: WebSocket, message: Record<string, unknown>): void {
  ws.send(JSON.stringify(message));
}

beforeAll((done) => {
  // Start the compiled server as a child process
  serverProcess = spawn('node', [DIST_SERVER], {
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: false,
  });

  serverProcess.stdout?.on('data', (data: Buffer) => {
    stdout += data.toString();
  });

  serverProcess.stderr?.on('data', (data: Buffer) => {
    // eslint-disable-next-line no-console
    console.error('Server stderr:', data.toString());
  });

  // Wait for server to be ready
  let attempts = 0;
  const tryConnect = () => {
    const ws = new WebSocket(SERVER_URL);
    ws.once('open', () => {
      ws.close();
      done();
    });
    ws.once('error', () => {
      attempts++;
      if (attempts > 20) {
        done(new Error('Server did not start in time'));
        return;
      }
      setTimeout(tryConnect, 200);
    });
  };
  setTimeout(tryConnect, 300);
});

afterAll((done) => {
  if (serverProcess) {
    serverProcess.kill('SIGTERM');
  }
  setTimeout(done, 500);
});

describe('ping / pong', () => {
  test('server responds to ping with pong', async () => {
    const ws = await connect();
    send(ws, { type: 'ping' });
    const msg = await nextMessage(ws);
    expect(msg.type).toBe('pong');
    try {
      for (let i = 0; i < 50 && !stdout.includes('ws_message_outbound'); i++) await sleep(20);
      const entries = stdout.trim().split('\n').map((line) => JSON.parse(line));
      for (const [direction, messageType] of [['inbound', 'ping'], ['outbound', 'pong']]) {
        expect(entries).toContainEqual(expect.objectContaining({
          event: `ws_message_${direction}`, direction, messageType,
          details: expect.objectContaining({ messageType }),
        }));
      }
    } finally { ws.close(); }
  });
});

describe('create_session', () => {
  test('server returns session_created with a sessionId', async () => {
    const ws = await connect();
    send(ws, { type: 'create_session' });
    const msg = await nextMessage(ws);
    expect(msg.type).toBe('session_created');
    expect(typeof msg.sessionId).toBe('string');
    expect((msg.sessionId as string).length).toBeGreaterThan(0);
    ws.close();
  });
});

describe('join_session', () => {
  test('second peer joins and tutor receives viewer_joined', async () => {
    const tutor = await connect();
    send(tutor, { type: 'create_session' });
    const created = await nextMessage(tutor);
    expect(created.type).toBe('session_created');
    const sessionId = created.sessionId as string;

    const viewer = await connect();
    send(viewer, { type: 'join_session', sessionId });

    // Tutor should receive viewer_joined
    const notification = await nextMessage(tutor);
    expect(notification.type).toBe('viewer_joined');
    expect(notification.viewerId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

    tutor.close();
    viewer.close();
  });

  test('third peer is rejected with SESSION_FULL', async () => {
    const tutor = await connect();
    send(tutor, { type: 'create_session' });
    const created = await nextMessage(tutor);
    const sessionId = created.sessionId as string;

    const viewer1 = await connect();
    send(viewer1, { type: 'join_session', sessionId });
    await nextMessage(tutor); // viewer_joined

    const viewer2 = await connect();
    send(viewer2, { type: 'join_session', sessionId });
    const error = await nextMessage(viewer2);
    expect(error.type).toBe('error');
    expect(error.code).toBe('SESSION_FULL');

    tutor.close();
    viewer1.close();
    viewer2.close();
  });
});

describe('offer / answer relay', () => {
  test('offer is relayed from tutor to viewer', async () => {
    const tutor = await connect();
    send(tutor, { type: 'create_session' });
    const created = await nextMessage(tutor);
    const sessionId = created.sessionId as string;

    const viewer = await connect();
    send(viewer, { type: 'join_session', sessionId });
    await nextMessage(tutor); // viewer_joined
    await nextMessage(viewer); // session_created

    const sdp = { type: 'offer', sdp: 'v=0\r\n...' };
    send(tutor, { type: 'offer', sessionId, sdp });

    const relayed = await nextMessage(viewer);
    expect(relayed.type).toBe('offer');
    expect(relayed.sdp).toEqual(sdp);

    tutor.close();
    viewer.close();
  });

  test('answer is relayed from viewer to tutor', async () => {
    const tutor = await connect();
    send(tutor, { type: 'create_session' });
    const created = await nextMessage(tutor);
    const sessionId = created.sessionId as string;

    const viewer = await connect();
    send(viewer, { type: 'join_session', sessionId });
    await nextMessage(tutor); // viewer_joined

    const sdp = { type: 'answer', sdp: 'v=0\r\n...' };
    send(viewer, { type: 'answer', sessionId, sdp });

    const relayed = await nextMessage(tutor);
    expect(relayed.type).toBe('answer');
    expect(relayed.sdp).toEqual(sdp);

    tutor.close();
    viewer.close();
  });
});

describe('ice_candidate relay', () => {
  test('ICE candidate is relayed to the other peer', async () => {
    const tutor = await connect();
    send(tutor, { type: 'create_session' });
    const created = await nextMessage(tutor);
    const sessionId = created.sessionId as string;

    const viewer = await connect();
    send(viewer, { type: 'join_session', sessionId });
    await nextMessage(tutor); // viewer_joined
    await nextMessage(viewer); // session_created

    const candidate = { candidate: 'candidate:1 1 UDP ...', sdpMid: '0', sdpMLineIndex: 0 };
    send(tutor, { type: 'ice_candidate', sessionId, candidate });

    const relayed = await nextMessage(viewer);
    expect(relayed.type).toBe('ice_candidate');
    expect(relayed.candidate).toEqual(candidate);

    tutor.close();
    viewer.close();
  });
});

describe('end_session', () => {
  test('end_session sends session_ended to both peers', async () => {
    const tutor = await connect();
    send(tutor, { type: 'create_session' });
    const created = await nextMessage(tutor);
    const sessionId = created.sessionId as string;

    const viewer = await connect();
    send(viewer, { type: 'join_session', sessionId });
    await nextMessage(tutor); // viewer_joined
    await nextMessage(viewer); // session_created

    // Both peers listen for session_ended
    const tutorEndPromise = nextMessage(tutor);
    const viewerEndPromise = nextMessage(viewer);

    send(tutor, { type: 'end_session', sessionId });

    const [tutorEnd, viewerEnd] = await Promise.all([tutorEndPromise, viewerEndPromise]);
    expect(tutorEnd.type).toBe('session_ended');
    expect(viewerEnd.type).toBe('session_ended');

    tutor.close();
    viewer.close();
  });
});

describe('rate fields relay', () => {
  test('rate fields sent in create_session are relayed in session_created to viewer', async () => {
    const tutor = await connect();
    send(tutor, { type: 'create_session', rateSatsPerInterval: 5, intervalSeconds: 30, freeSeconds: 90 });
    const tutorCreated = await nextMessage(tutor);
    expect(tutorCreated.type).toBe('session_created');
    expect(tutorCreated.rateSatsPerInterval).toBe(5);
    expect(tutorCreated.intervalSeconds).toBe(30);
    expect(tutorCreated.freeSeconds).toBe(90);
    const sessionId = tutorCreated.sessionId as string;

    const viewer = await connect();
    send(viewer, { type: 'join_session', sessionId });
    await nextMessage(tutor); // viewer_joined
    const viewerCreated = await nextMessage(viewer);
    expect(viewerCreated.type).toBe('session_created');
    expect(viewerCreated.rateSatsPerInterval).toBe(5);
    expect(viewerCreated.intervalSeconds).toBe(30);
    expect(viewerCreated.freeSeconds).toBe(90);

    tutor.close();
    viewer.close();
  });

  test('omitted rate fields default to rateSatsPerInterval=2 and intervalSeconds=10', async () => {
    const tutor = await connect();
    send(tutor, { type: 'create_session' });
    const tutorCreated = await nextMessage(tutor);
    expect(tutorCreated.type).toBe('session_created');
    expect(tutorCreated.rateSatsPerInterval).toBe(2);
    expect(tutorCreated.intervalSeconds).toBe(10);
    expect(tutorCreated.freeSeconds).toBe(0);
    const sessionId = tutorCreated.sessionId as string;

    const viewer = await connect();
    send(viewer, { type: 'join_session', sessionId });
    await nextMessage(tutor); // viewer_joined
    const viewerCreated = await nextMessage(viewer);
    expect(viewerCreated.type).toBe('session_created');
    expect(viewerCreated.rateSatsPerInterval).toBe(2);
    expect(viewerCreated.intervalSeconds).toBe(10);
    expect(viewerCreated.freeSeconds).toBe(0);

    tutor.close();
    viewer.close();
  });
});

describe('reconnect grace period', () => {
  test('peer rejoins its own slot by peerId and receives buffered messages', async () => {
    // Setup: tutor creates session, viewer joins
    const tutor = await connect();
    send(tutor, { type: 'create_session' });
    const created = await nextMessage(tutor);
    const sessionId = created.sessionId as string;

    const viewer = await connect();
    send(viewer, { type: 'join_session', sessionId });
    await nextMessage(tutor); // viewer_joined
    const viewerCreated = await nextMessage(viewer); // session_created
    const viewerPeerId = viewerCreated.peerId as string;
    const viewerToken = viewerCreated.rejoinToken as string;

    // Tutor sends an offer while viewer is about to disconnect
    const sdp = { type: 'offer', sdp: 'v=0\r\nreconnect-test' };

    // Close viewer connection to trigger grace period
    viewer.close();
    await sleep(200);

    // Tutor sends offer — viewer is gone, message should be buffered
    send(tutor, { type: 'offer', sessionId, sdp });
    await sleep(200);

    // Viewer reconnects with its own peerId
    const viewerNew = await connect();
    send(viewerNew, { type: 'rejoin_session', sessionId, peerId: viewerPeerId, rejoinToken: viewerToken });

    const rejoinedMsg = await nextMessage(viewerNew);
    expect(rejoinedMsg.type).toBe('session_rejoined');
    expect(rejoinedMsg.sessionId).toBe(sessionId);
    expect(rejoinedMsg.peerId).toBe(viewerPeerId);
    expect(rejoinedMsg.rejoinToken).toBe(viewerToken);
    expect(rejoinedMsg.bufferedCount).toBe(1);

    const bufferedMsg = await nextMessage(viewerNew);
    expect(bufferedMsg.type).toBe('offer');
    expect(bufferedMsg.sdp).toEqual(sdp);

    tutor.close();
    viewerNew.close();
  }, 15000);

  test('each peer restores its own slot, buffer and never the first disconnected peer\'s', async () => {
    const tutor = await connect();
    send(tutor, { type: 'create_session' });
    const created = await nextMessage(tutor);
    const sessionId = created.sessionId as string;
    const tutorPeerId = created.peerId as string;
    const tutorToken = created.rejoinToken as string;

    const viewer = await connect();
    send(viewer, { type: 'join_session', sessionId });
    await nextMessage(tutor); // viewer_joined
    const viewerCreated = await nextMessage(viewer); // session_created
    const viewerPeerId = viewerCreated.peerId as string;
    const viewerToken = viewerCreated.rejoinToken as string;
    expect(viewerPeerId).not.toBe(tutorPeerId);
    expect(viewerToken).not.toBe(tutorToken);

    // The two-peer cap means only one buffer can be filled while both slots sit in
    // grace: a peer must be connected to relay, and reconnecting flushes its own
    // buffer. So the tutor disconnects first and the still-connected viewer relays an
    // answer into the tutor's buffer, making the tutor the FIRST disconnected slot
    // and the one carrying a distinct message.
    const answer = { type: 'answer', sdp: 'v=0\r\nfor-tutor' };
    tutor.close();
    await sleep(200);
    send(viewer, { type: 'answer', sessionId, sdp: answer });
    await sleep(200);
    viewer.close();
    await sleep(200);

    // Viewer reconnects first. The first disconnected slot is the tutor, whose buffer
    // holds the answer. The viewer must restore its OWN slot: no buffered answer.
    const viewerNew = await connect();
    send(viewerNew, { type: 'rejoin_session', sessionId, peerId: viewerPeerId, rejoinToken: viewerToken });
    const viewerRejoined = await nextMessage(viewerNew);
    expect(viewerRejoined.type).toBe('session_rejoined');
    expect(viewerRejoined.peerId).toBe(viewerPeerId);
    expect(viewerRejoined.bufferedCount).toBe(0);
    // Prove nothing foreign was flushed: a ping returns a pong, not the tutor's answer.
    send(viewerNew, { type: 'ping' });
    const afterRejoin = await nextMessage(viewerNew);
    expect(afterRejoin.type).toBe('pong');

    // Give the reconnected viewer its own buffered offer, then restore the tutor.
    const offer = { type: 'offer', sdp: 'v=0\r\nfor-viewer' };
    viewerNew.close();
    await sleep(200);

    // Tutor reconnects with its own peerId and receives only its buffered answer.
    const tutorNew = await connect();
    send(tutorNew, { type: 'rejoin_session', sessionId, peerId: tutorPeerId, rejoinToken: tutorToken });
    const tutorRejoined = await nextMessage(tutorNew);
    expect(tutorRejoined.type).toBe('session_rejoined');
    expect(tutorRejoined.peerId).toBe(tutorPeerId);
    expect(tutorRejoined.bufferedCount).toBe(1);
    const tutorBuffered = await nextMessage(tutorNew);
    expect(tutorBuffered.type).toBe('answer');
    expect(tutorBuffered.sdp).toEqual(answer);

    // The restored tutor can now buffer a distinct offer for the viewer's slot.
    send(tutorNew, { type: 'offer', sessionId, sdp: offer });
    await sleep(200);
    const viewerLast = await connect();
    send(viewerLast, { type: 'rejoin_session', sessionId, peerId: viewerPeerId, rejoinToken: viewerToken });
    const viewerLastRejoined = await nextMessage(viewerLast);
    expect(viewerLastRejoined.type).toBe('session_rejoined');
    expect(viewerLastRejoined.peerId).toBe(viewerPeerId);
    expect(viewerLastRejoined.bufferedCount).toBe(1);
    const viewerLastBuffered = await nextMessage(viewerLast);
    expect(viewerLastBuffered.type).toBe('offer');
    expect(viewerLastBuffered.sdp).toEqual(offer);

    tutorNew.close();
    viewerLast.close();
  }, 20000);

  test('rejoin with unknown peerId returns PEER_NOT_FOUND and leaves the grace slot intact', async () => {
    const tutor = await connect();
    send(tutor, { type: 'create_session' });
    const created = await nextMessage(tutor);
    const sessionId = created.sessionId as string;

    const viewer = await connect();
    send(viewer, { type: 'join_session', sessionId });
    await nextMessage(tutor); // viewer_joined
    const viewerCreated = await nextMessage(viewer);
    const viewerPeerId = viewerCreated.peerId as string;
    const viewerToken = viewerCreated.rejoinToken as string;

    const sdp = { type: 'offer', sdp: 'v=0\r\nintact' };
    viewer.close();
    await sleep(200);
    send(tutor, { type: 'offer', sessionId, sdp });
    await sleep(200);

    // Unknown peerId: rejected before any token check, every slot untouched.
    const stranger = await connect();
    send(stranger, { type: 'rejoin_session', sessionId, peerId: 'not-a-real-slot', rejoinToken: viewerToken });
    const unknownErr = await nextMessage(stranger);
    expect(unknownErr.type).toBe('error');
    expect(unknownErr.code).toBe('PEER_NOT_FOUND');

    // Missing peerId: same rejection.
    send(stranger, { type: 'rejoin_session', sessionId });
    const missingErr = await nextMessage(stranger);
    expect(missingErr.type).toBe('error');
    expect(missingErr.code).toBe('PEER_NOT_FOUND');
    stranger.close();

    // The real owner can still restore the untouched grace slot and its buffer.
    const viewerNew = await connect();
    send(viewerNew, { type: 'rejoin_session', sessionId, peerId: viewerPeerId, rejoinToken: viewerToken });
    const rejoined = await nextMessage(viewerNew);
    expect(rejoined.type).toBe('session_rejoined');
    expect(rejoined.peerId).toBe(viewerPeerId);
    expect(rejoined.bufferedCount).toBe(1);
    const buffered = await nextMessage(viewerNew);
    expect(buffered.type).toBe('offer');
    expect(buffered.sdp).toEqual(sdp);

    tutor.close();
    viewerNew.close();
  }, 15000);

  test('a repeat rejoin on the already restored socket acks without re-flushing', async () => {
    const tutor = await connect();
    send(tutor, { type: 'create_session' });
    const created = await nextMessage(tutor);
    const sessionId = created.sessionId as string;

    const viewer = await connect();
    send(viewer, { type: 'join_session', sessionId });
    await nextMessage(tutor); // viewer_joined
    const viewerCreated = await nextMessage(viewer);
    const viewerPeerId = viewerCreated.peerId as string;
    const viewerToken = viewerCreated.rejoinToken as string;

    const sdp = { type: 'offer', sdp: 'v=0\r\nonce' };
    viewer.close();
    await sleep(200);
    send(tutor, { type: 'offer', sessionId, sdp });
    await sleep(200);

    const viewerNew = await connect();
    send(viewerNew, { type: 'rejoin_session', sessionId, peerId: viewerPeerId, rejoinToken: viewerToken });
    const rejoined = await nextMessage(viewerNew);
    expect(rejoined.type).toBe('session_rejoined');
    expect(rejoined.bufferedCount).toBe(1);
    const buffered = await nextMessage(viewerNew);
    expect(buffered.type).toBe('offer');
    expect(buffered.sdp).toEqual(sdp);

    // Second rejoin on the same, already active socket: ack with no re-delivery.
    send(viewerNew, { type: 'rejoin_session', sessionId, peerId: viewerPeerId, rejoinToken: viewerToken });
    const second = await nextMessage(viewerNew);
    expect(second.type).toBe('session_rejoined');
    expect(second.peerId).toBe(viewerPeerId);
    expect(second.bufferedCount).toBe(0);
    // Confirm the buffered offer was not sent again.
    send(viewerNew, { type: 'ping' });
    const after = await nextMessage(viewerNew);
    expect(after.type).toBe('pong');

    tutor.close();
    viewerNew.close();
  }, 15000);

  test('one peer\'s token cannot restore another peer\'s slot', async () => {
    const tutor = await connect();
    send(tutor, { type: 'create_session' });
    const created = await nextMessage(tutor);
    const sessionId = created.sessionId as string;
    const tutorPeerId = created.peerId as string;
    const tutorToken = created.rejoinToken as string;

    const viewer = await connect();
    send(viewer, { type: 'join_session', sessionId });
    await nextMessage(tutor); // viewer_joined
    const viewerCreated = await nextMessage(viewer);
    const viewerToken = viewerCreated.rejoinToken as string;

    // Buffer an answer for the tutor's slot, then leave both slots in grace.
    const answer = { type: 'answer', sdp: 'v=0\r\nfor-tutor-slot' };
    tutor.close();
    await sleep(200);
    send(viewer, { type: 'answer', sessionId, sdp: answer });
    await sleep(200);
    viewer.close();
    await sleep(200);

    // The viewer's token presented with the tutor's slot id is unauthorized.
    const attacker = await connect();
    send(attacker, { type: 'rejoin_session', sessionId, peerId: tutorPeerId, rejoinToken: viewerToken });
    const denied = await nextMessage(attacker);
    expect(denied.type).toBe('error');
    expect(denied.code).toBe('REJOIN_UNAUTHORIZED');
    attacker.close();

    // The tutor's own token still restores its untouched slot and buffered answer.
    const tutorNew = await connect();
    send(tutorNew, { type: 'rejoin_session', sessionId, peerId: tutorPeerId, rejoinToken: tutorToken });
    const tutorRejoined = await nextMessage(tutorNew);
    expect(tutorRejoined.type).toBe('session_rejoined');
    expect(tutorRejoined.peerId).toBe(tutorPeerId);
    expect(tutorRejoined.bufferedCount).toBe(1);
    const tutorBuffered = await nextMessage(tutorNew);
    expect(tutorBuffered.type).toBe('answer');
    expect(tutorBuffered.sdp).toEqual(answer);

    tutorNew.close();
  }, 20000);

  test('absent, empty and wrong tokens are rejected but leave the slot restorable', async () => {
    const tutor = await connect();
    send(tutor, { type: 'create_session' });
    const created = await nextMessage(tutor);
    const sessionId = created.sessionId as string;

    const viewer = await connect();
    send(viewer, { type: 'join_session', sessionId });
    await nextMessage(tutor); // viewer_joined
    const viewerCreated = await nextMessage(viewer);
    const viewerPeerId = viewerCreated.peerId as string;
    const viewerToken = viewerCreated.rejoinToken as string;
    const wrongToken = (viewerToken[0] === '0' ? '1' : '0') + viewerToken.slice(1);

    const sdp = { type: 'offer', sdp: 'v=0\r\nguarded' };
    viewer.close();
    await sleep(200);
    send(tutor, { type: 'offer', sessionId, sdp });
    await sleep(200);

    // Absent, empty and wrong-but-same-length tokens are each unauthorized.
    const stranger = await connect();
    send(stranger, { type: 'rejoin_session', sessionId, peerId: viewerPeerId });
    const absent = await nextMessage(stranger);
    expect(absent.code).toBe('REJOIN_UNAUTHORIZED');
    send(stranger, { type: 'rejoin_session', sessionId, peerId: viewerPeerId, rejoinToken: '' });
    const empty = await nextMessage(stranger);
    expect(empty.code).toBe('REJOIN_UNAUTHORIZED');
    send(stranger, { type: 'rejoin_session', sessionId, peerId: viewerPeerId, rejoinToken: wrongToken });
    const wrong = await nextMessage(stranger);
    expect(wrong.code).toBe('REJOIN_UNAUTHORIZED');
    send(stranger, { type: 'rejoin_session', sessionId, peerId: viewerPeerId, rejoinToken: 'ab' });
    const short = await nextMessage(stranger);
    expect(short.code).toBe('REJOIN_UNAUTHORIZED');
    send(stranger, { type: 'rejoin_session', sessionId, peerId: viewerPeerId, rejoinToken: `é${viewerToken.slice(1)}` });
    const multibyte = await nextMessage(stranger);
    expect(multibyte.code).toBe('REJOIN_UNAUTHORIZED');
    stranger.close();

    // The owner's token still restores the untouched slot and its buffer.
    const viewerNew = await connect();
    send(viewerNew, { type: 'rejoin_session', sessionId, peerId: viewerPeerId, rejoinToken: viewerToken });
    const rejoined = await nextMessage(viewerNew);
    expect(rejoined.type).toBe('session_rejoined');
    expect(rejoined.bufferedCount).toBe(1);
    const buffered = await nextMessage(viewerNew);
    expect(buffered.type).toBe('offer');
    expect(buffered.sdp).toEqual(sdp);

    tutor.close();
    viewerNew.close();
  }, 15000);

  test('rejoin fails with SESSION_NOT_FOUND for unknown session', async () => {
    const ws = await connect();
    send(ws, { type: 'rejoin_session', sessionId: 'nonexistent-session-id', peerId: 'whatever' });
    const msg = await nextMessage(ws);
    expect(msg.type).toBe('error');
    expect(msg.code).toBe('SESSION_NOT_FOUND');
    ws.close();
  });
});
