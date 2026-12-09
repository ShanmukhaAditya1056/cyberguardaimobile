import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';

import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';

import { createApp } from '../src/app.js';
import { loadModels } from '../src/engines/modelStore.js';
import { BlockedSender, SmsThreat } from '../src/models/messages.js';
import { User } from '../src/models/User.js';
import { setTokenVerifierForTests } from '../src/services/firebaseAdmin.js';

/**
 * Account linking and the SMS-threat sync, against a real (in-memory) MongoDB.
 *
 * Firebase is replaced by a lookup table of fake tokens: the suites cannot
 * mint real ID tokens, and what is under test is what this server does with
 * verified claims — which account they resolve to and what that account can
 * reach — not Google's signature check.
 */

const TOKENS = {
  alice: { uid: 'uid-alice', email: 'alice@example.com', email_verified: true },
  bob: { uid: 'uid-bob', email: 'bob@example.com', email_verified: true },
  // Registered in Firebase with someone else's address, never verified.
  impostor: { uid: 'uid-impostor', email: 'victim@example.com', email_verified: false },
  victim: { uid: 'uid-victim', email: 'victim@example.com', email_verified: true },
};

const PHISHING_URL = 'http://secure-hdfc-verify.tk/kyc-update';
const DEVICE = 'device-aaaa1111';

let mongo;
let server;
let base;

before(async () => {
  // CI points this at its MongoDB service. It is deliberately not MONGO_URI:
  // the server loads .env, and this suite empties its collections before
  // every test, so it must never pick up a developer's real database.
  // Locally, with it unset, an in-memory MongoDB is started instead.
  let uri = process.env.TEST_MONGO_URI;
  if (!uri) {
    mongo = await MongoMemoryServer.create();
    uri = mongo.getUri();
  }
  await mongoose.connect(uri);
  await Promise.all([User.init(), SmsThreat.init(), BlockedSender.init()]);
  await loadModels();

  setTokenVerifierForTests(async (token) => {
    const claims = TOKENS[token];
    if (!claims) {
      const err = new Error('That sign-in could not be verified. Try again.');
      err.status = 401;
      throw err;
    }
    return claims;
  });

  server = createApp().listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  setTokenVerifierForTests(null);
  server?.close();
  await mongoose.disconnect();
  await mongo?.stop();
});

beforeEach(async () => {
  await Promise.all([
    User.deleteMany({}),
    SmsThreat.deleteMany({}),
    BlockedSender.deleteMany({}),
  ]);
});

// ── helpers ─────────────────────────────────────────────────────────────

// The sign-in routes allow 20 attempts per IP per 15 minutes, and this suite
// signs in more often than that from one address. The app trusts one proxy
// hop (as in production), so each sign-in presents its own client address.
let ipSeq = 0;
const freshIp = () => `10.0.${Math.floor(++ipSeq / 250)}.${ipSeq % 250}`;

const call = (path, { method = 'GET', body, token, cookie, ip } = {}) =>
  fetch(base + path, {
    method,
    headers: {
      ...(ip ? { 'X-Forwarded-For': ip } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

/** Signs in through Firebase the way the browser does; returns the cookie. */
async function webSession(token) {
  const res = await call('/api/auth/session', {
    method: 'POST',
    body: { idToken: token },
    ip: freshIp(),
  });
  assert.equal(res.status, 200, `session for ${token}`);
  return res.headers.getSetCookie()[0].split(';')[0];
}

let seq = 0;
const threat = (overrides = {}) => ({
  clientId: `client-${String(++seq).padStart(6, '0')}`,
  url: PHISHING_URL,
  sender: { masked: 'VM-HDFCBK', kind: 'shortcode', key: 's:VM-HDFCBK' },
  deviceScore: 80,
  deviceReasons: ['Suspicious TLD'],
  detectedAt: new Date().toISOString(),
  ...overrides,
});

const upload = (token, threats, deviceId = DEVICE) =>
  call('/api/mobile/threats', {
    method: 'POST',
    token,
    body: { deviceId, threats },
  });

async function listFor(cookie, query = '') {
  const res = await call(`/api/messages${query}`, { cookie });
  assert.equal(res.status, 200);
  return res.json();
}

// ── Phase 0: account linking ────────────────────────────────────────────

describe('linking a Firebase sign-in to an existing account', () => {
  async function registerLocalVictim() {
    const res = await call('/api/auth/register', {
      method: 'POST',
      body: { email: 'victim@example.com', password: 'correct-horse-battery' },
      ip: freshIp(),
    });
    assert.equal(res.status, 201);
  }

  it('refuses an unverified address on the web session route', async () => {
    await registerLocalVictim();
    const res = await call('/api/auth/session', {
      method: 'POST',
      body: { idToken: 'impostor' },
      ip: freshIp(),
    });
    assert.equal(res.status, 409);
    const victim = await User.findOne({ email: 'victim@example.com' });
    assert.equal(victim.firebaseUid, undefined, 'account must stay unlinked');
  });

  it('refuses an unverified address on the phone routes too', async () => {
    await registerLocalVictim();
    const res = await call('/api/mobile/sync', { token: 'impostor' });
    assert.equal(res.status, 409);
  });

  it('adopts the account once Firebase has verified the address', async () => {
    await registerLocalVictim();
    const before = await User.findOne({ email: 'victim@example.com' });
    await webSession('victim');
    const after = await User.findOne({ email: 'victim@example.com' });
    assert.equal(after.firebaseUid, 'uid-victim');
    assert.equal(after._id.toString(), before._id.toString());
  });

  it('gives the phone and the browser the same account', async () => {
    const cookie = await webSession('alice');
    assert.equal((await upload('alice', [threat()])).status, 201);
    const { threats } = await listFor(cookie);
    assert.equal(threats.length, 1);
    assert.equal(await User.countDocuments({ email: 'alice@example.com' }), 1);
  });
});

// ── auth boundaries ─────────────────────────────────────────────────────

describe('auth boundary', () => {
  it('phone routes require a bearer token, not a cookie', async () => {
    const cookie = await webSession('alice');
    for (const opts of [{}, { cookie }, { token: 'forged' }]) {
      const res = await call('/api/mobile/sync', opts);
      assert.equal(res.status, 401, JSON.stringify(opts));
    }
  });

  it('console routes require a cookie, not a bearer token', async () => {
    for (const opts of [{}, { token: 'alice' }]) {
      const res = await call('/api/messages', opts);
      assert.equal(res.status, 401, JSON.stringify(opts));
    }
  });
});

// ── uploads ─────────────────────────────────────────────────────────────

describe('uploading flagged messages', () => {
  it('rejects a message body — the privacy boundary', async () => {
    const res = await upload('alice', [threat({ body: 'Your OTP is 482913' })]);
    assert.equal(res.status, 400);
    assert.equal(await SmsThreat.countDocuments(), 0);
  });

  it('rejects unknown fields on the batch and sender too', async () => {
    const extraSender = threat({
      sender: { masked: 'X', kind: 'number', key: 'h:abc', number: '+919876543210' },
    });
    assert.equal((await upload('alice', [extraSender])).status, 400);
    const res = await call('/api/mobile/threats', {
      method: 'POST',
      token: 'alice',
      body: { deviceId: DEVICE, threats: [threat()], contacts: [] },
    });
    assert.equal(res.status, 400);
  });

  it('rejects an oversized batch and a future timestamp', async () => {
    const many = Array.from({ length: 51 }, () => threat());
    assert.equal((await upload('alice', many)).status, 400);
    const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    assert.equal((await upload('alice', [threat({ detectedAt: future })])).status, 400);
  });

  it('re-scores every link on the server', async () => {
    const res = await upload('alice', [
      threat({ url: PHISHING_URL, deviceScore: 10 }),
      threat({ url: 'https://www.google.com/', deviceScore: 99 }),
    ]);
    assert.equal(res.status, 201);
    const phishing = await SmsThreat.findOne({ url: /hdfc-verify/ });
    const google = await SmsThreat.findOne({ url: /google/ });
    assert.equal(phishing.isPhishing, true);
    assert.ok(phishing.shapReasons.length > 0);
    assert.equal(phishing.domain, 'secure-hdfc-verify.tk');
    assert.equal(phishing.deviceScore, 10, 'the phone score is kept for reference');
    assert.equal(google.isPhishing, false);
  });

  it('stores a retried upload once', async () => {
    const t = threat();
    const first = await (await upload('alice', [t])).json();
    const second = await (await upload('alice', [t])).json();
    assert.deepEqual(first, { accepted: 1, duplicates: 0 });
    assert.deepEqual(second, { accepted: 0, duplicates: 1 });
    assert.equal(await SmsThreat.countDocuments(), 1);
  });
});

// ── isolation ───────────────────────────────────────────────────────────

describe('per-account isolation', () => {
  it("one account cannot see or change another's threats", async () => {
    await upload('alice', [threat()]);
    const aliceCookie = await webSession('alice');
    const bobCookie = await webSession('bob');
    const [mine] = (await listFor(aliceCookie)).threats;

    assert.deepEqual((await listFor(bobCookie)).threats, []);
    const attempts = [
      ['PATCH', `/api/messages/${mine.id}`, { status: 'false_positive' }],
      ['DELETE', `/api/messages/${mine.id}`, undefined],
      ['POST', '/api/messages/blocked', { threatId: mine.id }],
    ];
    for (const [method, path, body] of attempts) {
      const res = await call(path, { method, body, cookie: bobCookie });
      assert.equal(res.status, 404, `${method} ${path}`);
    }
    const untouched = await SmsThreat.findById(mine.id);
    assert.equal(untouched.status, 'new');
  });

  it('never exposes the owner or the sender key to the console', async () => {
    await upload('alice', [threat()]);
    const [t] = (await listFor(await webSession('alice'))).threats;
    assert.equal(t.user, undefined);
    assert.equal(t.sender.key, undefined);
    assert.equal(t.sender.masked, 'VM-HDFCBK');
  });

  it('answers 404 for a malformed id instead of erroring', async () => {
    const cookie = await webSession('alice');
    const res = await call('/api/messages/not-an-id', {
      method: 'PATCH',
      cookie,
      body: { status: 'confirmed' },
    });
    assert.equal(res.status, 404);
  });
});

// ── triage and sync back to the phone ───────────────────────────────────

describe('triage decisions reach the phone', () => {
  it('a false positive is returned as a domain to trust', async () => {
    await upload('alice', [threat()]);
    const cookie = await webSession('alice');
    const [t] = (await listFor(cookie)).threats;

    const res = await call(`/api/messages/${t.id}`, {
      method: 'PATCH',
      cookie,
      body: { status: 'false_positive' },
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).threat.status, 'false_positive');

    const sync = await (await call('/api/mobile/sync', { token: 'alice' })).json();
    assert.deepEqual(sync.falsePositiveDomains, ['secure-hdfc-verify.tk']);
  });

  it('blocking covers every message from that sender, past and future', async () => {
    const other = { masked: '••••••••12', kind: 'number', key: 'h:0123456789abcdef' };
    await upload('alice', [threat(), threat(), threat({ sender: other })]);
    const cookie = await webSession('alice');
    const fromBank = (await listFor(cookie)).threats.find(
      (t) => t.sender.masked === 'VM-HDFCBK',
    );

    const blockRes = await call('/api/messages/blocked', {
      method: 'POST',
      cookie,
      body: { threatId: fromBank.id },
    });
    assert.equal(blockRes.status, 201);
    const { blocked } = await blockRes.json();

    const statuses = (await listFor(cookie)).threats.map((t) => t.status).sort();
    assert.deepEqual(statuses, ['blocked', 'blocked', 'new']);

    let sync = await (await call('/api/mobile/sync', { token: 'alice' })).json();
    assert.deepEqual(sync.blockedSenders, ['s:VM-HDFCBK']);

    await upload('alice', [threat()]);
    const blockedNow = await listFor(cookie, '?status=blocked');
    assert.equal(blockedNow.threats.length, 3, 'new message arrives pre-blocked');

    const unblock = await call(`/api/messages/blocked/${blocked.id}`, {
      method: 'DELETE',
      cookie,
    });
    assert.equal(unblock.status, 200);
    sync = await (await call('/api/mobile/sync', { token: 'alice' })).json();
    assert.deepEqual(sync.blockedSenders, []);
  });

  it('pages through threats newest first', async () => {
    const t1 = new Date(Date.now() - 3000).toISOString();
    const t2 = new Date(Date.now() - 2000).toISOString();
    const t3 = new Date(Date.now() - 1000).toISOString();
    await upload('alice', [
      threat({ detectedAt: t1 }),
      threat({ detectedAt: t2 }),
      threat({ detectedAt: t3 }),
    ]);
    const cookie = await webSession('alice');

    const first = await listFor(cookie, '?limit=2');
    assert.deepEqual(
      first.threats.map((t) => t.detectedAt),
      [t3, t2],
    );
    const second = await listFor(
      cookie,
      `?limit=2&before=${encodeURIComponent(first.nextCursor)}`,
    );
    assert.deepEqual(second.threats.map((t) => t.detectedAt), [t1]);
    assert.equal(second.nextCursor, null);
  });
});
