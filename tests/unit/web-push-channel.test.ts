// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: Web Push Channel + Engine Wiring (W4-A)
//
// Covers the REAL Web Push delivery path:
//   - RFC 8291 aes128gcm payload encryption (round-trip decrypted
//     with the subscriber's private key — proves real crypto, not a
//     plaintext POST)
//   - RFC 8292 VAPID ES256 JWT (signature verified with the VAPID
//     public key; aud/exp/sub claims checked)
//   - sendPushNotification: correct request shape (headers + body),
//     expired-subscription cleanup (404/410), honest failure without
//     VAPID keys, rate limiting (30/hour)
//   - subscription lifecycle: save (ownership), unsubscribe
//   - notification-engine wiring: push dispatch included when
//     pushEnabled, type-specific overrides honored, DND suppresses
//     the push channel, audit on delivery
//
// The push service endpoints are mocked (no real network).
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import crypto from 'crypto';

vi.mock('@/lib/db', () => ({
  db: {
    notificationPreferences: {
      findUnique: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      upsert: vi.fn(),
    },
    notification: { create: vi.fn() },
    auditLog: { create: vi.fn() },
  },
}));

import {
  buildVapidAuthorizationHeader,
  encryptPayloadAes128Gcm,
  generateVapidKeys,
  getPushSubscriptions,
  removePushSubscription,
  savePushSubscription,
  sendPushNotification,
} from '@/lib/notification-channels/push-channel';
import { dispatchToChannels } from '@/lib/notification-engine';
import { db } from '@/lib/db';

const mockDb = db as any;

// ── Subscriber key material (as a browser would generate) ───────────

function makeSubscriber() {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  return {
    ecdh,
    p256dh: ecdh.getPublicKey().toString('base64url'),
    auth: crypto.randomBytes(16).toString('base64url'),
  };
}

function makeVapidKeys() {
  return generateVapidKeys();
}

// ── fetch mocking ──────────────────────────────────────────────────

let fetchCalls: Array<{ url: string; init: RequestInit }>;

beforeEach(() => {
  vi.clearAllMocks();
  fetchCalls = [];
  const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
    fetchCalls.push({ url, init });
    return {
      ok: true,
      status: 201,
      headers: { get: () => null },
      json: async () => ({}),
    } as unknown as Response;
  });
  vi.stubGlobal('fetch', fetchMock);

  // Preferences row with one stored subscription (set per-test below).
  mockDb.notificationPreferences.findUnique.mockResolvedValue(null);
  mockDb.auditLog.create.mockResolvedValue({});
  delete process.env.VAPID_PUBLIC_KEY;
  delete process.env.VAPID_PRIVATE_KEY;
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.VAPID_PUBLIC_KEY;
  delete process.env.VAPID_PRIVATE_KEY;
});

function configurePush(vapid: { publicKey: string; privateKey: string }) {
  process.env.VAPID_PUBLIC_KEY = vapid.publicKey;
  process.env.VAPID_PRIVATE_KEY = vapid.privateKey;
}

function storedPrefs(overrides: Record<string, unknown> = {}) {
  return {
    id: 'prefs-1',
    userId: 'user-1',
    inAppEnabled: true,
    emailEnabled: false,
    telegramEnabled: false,
    whatsappEnabled: false,
    pushEnabled: true,
    pushSubscriptions: JSON.stringify([]),
    dndStartTime: null,
    dndEndTime: null,
    dndTimezone: null,
    typePreferences: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function withSubscription(prefs: Record<string, unknown>, subscriber: ReturnType<typeof makeSubscriber>) {
  return storedPrefs({
    ...prefs,
    pushEnabled: true,
    pushSubscriptions: JSON.stringify([
      {
        endpoint: 'https://push.example.com/sub/1000',
        keys: { p256dh: subscriber.p256dh, auth: subscriber.auth },
        userAgent: 'vitest',
        createdAt: new Date().toISOString(),
      },
    ]),
  });
}

// ═══ RFC 8291: payload encryption round-trip ═══════════════════════

describe('encryptPayloadAes128Gcm (RFC 8291)', () => {
  it('produces a body the SUBSCRIBER can decrypt with their private key', () => {
    const subscriber = makeSubscriber();
    const payload = JSON.stringify({ title: 'Deal won', body: 'Acme closed — $12,000' });

    const { body } = encryptPayloadAes128Gcm(payload, {
      p256dh: subscriber.p256dh,
      auth: subscriber.auth,
    });

    // ── Decrypt exactly as the browser push service would ──
    const salt = body.subarray(0, 16);
    const rs = body.readUInt32BE(16);
    const keyIdLen = body[20];
    expect(keyIdLen).toBe(65);
    const appServerPublicRaw = body.subarray(21, 21 + keyIdLen);
    const ciphertext = body.subarray(21 + keyIdLen, body.length - 16);
    const tag = body.subarray(body.length - 16);

    const ecdhSecret = subscriber.ecdh.computeSecret(appServerPublicRaw);
    const authSecret = Buffer.from(subscriber.auth, 'base64url');
    const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), appServerPublicRaw]);
    const prkKey = Buffer.from(crypto.hkdfSync('sha256', ecdhSecret, authSecret, keyInfo, 32));
    const cek = Buffer.from(
      crypto.hkdfSync('sha256', prkKey, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16)
    );
    const nonce = Buffer.from(
      crypto.hkdfSync('sha256', prkKey, salt, Buffer.from('Content-Encoding: nonce\0'), 12)
    );
    const decipher = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);

    // aes128gcm record: content || 0x02 delimiter.
    expect(plaintext[plaintext.length - 1]).toBe(0x02);
    const content = plaintext.subarray(0, plaintext.length - 1).toString('utf8');
    expect(content).toBe(payload);
    expect(rs).toBeGreaterThanOrEqual(plaintext.length);
  });

  it('is non-deterministic (fresh salt + ephemeral keys each time)', () => {
    const subscriber = makeSubscriber();
    const a = encryptPayloadAes128Gcm('same', {
      p256dh: subscriber.p256dh,
      auth: subscriber.auth,
    });
    const b = encryptPayloadAes128Gcm('same', {
      p256dh: subscriber.p256dh,
      auth: subscriber.auth,
    });
    expect(Buffer.compare(a.body, b.body)).not.toBe(0);
  });

  it('rejects malformed subscription keys', () => {
    expect(() =>
      encryptPayloadAes128Gcm('x', { p256dh: 'not-a-key', auth: 'nope' })
    ).toThrow();
  });
});

// ═══ RFC 8292: VAPID authorization ═════════════════════════════════

describe('buildVapidAuthorizationHeader (RFC 8292)', () => {
  it('produces a verifiable ES256 JWT with aud/exp/sub claims', () => {
    const vapid = makeVapidKeys();
    const endpoint = 'https://push.example.com/sub/1000';
    const header = buildVapidAuthorizationHeader({
      endpoint,
      publicKey: vapid.publicKey,
      privateKey: vapid.privateKey,
      subject: 'mailto:ops@acquisitionos.test',
    });

    expect(header.startsWith('vapid t=')).toBe(true);
    expect(header).toContain(`k=${vapid.publicKey}`);

    const token = header.match(/t=([^,]+),/)?.[1] as string;
    const [h, p, s] = token.split('.');
    expect(JSON.parse(Buffer.from(h, 'base64url').toString())).toEqual({
      typ: 'JWT',
      alg: 'ES256',
    });
    const claims = JSON.parse(Buffer.from(p, 'base64url').toString());
    expect(claims.aud).toBe('https://push.example.com');
    expect(claims.sub).toBe('mailto:ops@acquisitionos.test');
    expect(claims.exp).toBeGreaterThan(Math.floor(Date.now() / 1000));

    // Verify the signature with the VAPID PUBLIC key (raw r||s form,
    // i.e. the IEEE P1363 DSA encoding).
    const rawSignature = Buffer.from(s, 'base64url');
    expect(rawSignature.length).toBe(64);
    const pubRaw = Buffer.from(vapid.publicKey, 'base64url');
    const publicKey = crypto.createPublicKey({
      key: {
        kty: 'EC',
        crv: 'P-256',
        x: pubRaw.subarray(1, 33).toString('base64url'),
        y: pubRaw.subarray(33, 65).toString('base64url'),
      },
      format: 'jwk',
    });
    expect(
      crypto.verify(
        'SHA256',
        Buffer.from(`${h}.${p}`),
        { key: publicKey, dsaEncoding: 'ieee-p1363' },
        rawSignature
      )
    ).toBe(true);
  });
});

// ═══ sendPushNotification (real protocol over mocked fetch) ════════

describe('sendPushNotification', () => {
  it('sends an RFC 8291-encrypted body with VAPID headers to the endpoint', async () => {
    const vapid = makeVapidKeys();
    configurePush(vapid);
    const subscriber = makeSubscriber();
    mockDb.notificationPreferences.findUnique.mockResolvedValue(
      withSubscription({}, subscriber)
    );

    const result = await sendPushNotification({
      userId: 'user-1',
      title: 'Deal won',
      message: 'Acme closed — $12,000',
      type: 'deal_won',
    });
    expect(result.sent).toBe(true);
    expect(fetchCalls).toHaveLength(1);

    const { url, init } = fetchCalls[0];
    expect(url).toBe('https://push.example.com/sub/1000');
    const headers = init.headers as Record<string, string>;
    expect(headers['Content-Encoding']).toBe('aes128gcm');
    expect(headers['Content-Type']).toBe('application/octet-stream');
    expect(headers['TTL']).toBe('86400');
    expect(headers['Authorization'].startsWith('vapid t=')).toBe(true);
    expect(headers['Crypto-Key'].startsWith('p256dh=')).toBe(true);

    // The body is NOT the plaintext payload — it is encrypted.
    const body = Buffer.from(init.body as Uint8Array);
    expect(body.toString('utf8')).not.toContain('Deal won');
    expect(body[20]).toBe(65); // keyid length for P-256 raw
    expect(body.length).toBeGreaterThan(21 + 65 + 16);
  });

  it('reports honest failure when VAPID keys are not configured (no fake send)', async () => {
    mockDb.notificationPreferences.findUnique.mockResolvedValue(
      withSubscription({}, makeSubscriber())
    );
    const result = await sendPushNotification({
      userId: 'user-1',
      title: 'x',
      message: 'y',
      type: 'system',
    });
    expect(result.sent).toBe(false);
    expect(result.error).toContain('VAPID');
    expect(fetchCalls).toHaveLength(0);
  });

  it('reports honest failure when no subscriptions are registered', async () => {
    configurePush(makeVapidKeys());
    mockDb.notificationPreferences.findUnique.mockResolvedValue(
      storedPrefs({ pushEnabled: true })
    );
    const result = await sendPushNotification({
      userId: 'user-1',
      title: 'x',
      message: 'y',
      type: 'system',
    });
    expect(result.sent).toBe(false);
    expect(result.error).toContain('No push subscriptions');
    expect(fetchCalls).toHaveLength(0);
  });

  it('removes expired subscriptions on 404/410 and reports the failure', async () => {
    configurePush(makeVapidKeys());
    const subscriber = makeSubscriber();
    mockDb.notificationPreferences.findUnique.mockResolvedValue(
      withSubscription({}, subscriber)
    );
    vi.unstubAllGlobals();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: false, status: 410, headers: { get: () => null } } as unknown as Response))
    );

    const result = await sendPushNotification({
      userId: 'user-1',
      title: 'x',
      message: 'y',
      type: 'system',
    });
    expect(result.sent).toBe(false);
    expect(result.failedSubscriptions).toContain('https://push.example.com/sub/1000');
    // Expired-subscription cleanup removes it from the stored list.
    expect(mockDb.notificationPreferences.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: 'user-1' },
        data: expect.objectContaining({
          pushSubscriptions: JSON.stringify([]),
          pushEnabled: false,
        }),
      })
    );
  });

  it('enforces the 30/hour rate limit per user', async () => {
    configurePush(makeVapidKeys());
    const subscriber = makeSubscriber();
    // Distinct user: the rate limiter is module-level state, shared
    // across the tests of this file.
    const userId = 'user-ratelimit';
    mockDb.notificationPreferences.findUnique.mockResolvedValue(
      withSubscription({}, subscriber)
    );
    for (let i = 0; i < 30; i += 1) {
      const ok = await sendPushNotification({
        userId,
        title: `t${i}`,
        message: 'm',
        type: 'system',
      });
      expect(ok.sent, `send ${i + 1}`).toBe(true);
    }
    const limited = await sendPushNotification({
      userId,
      title: 't31',
      message: 'm',
      type: 'system',
    });
    expect(limited.sent).toBe(false);
    expect(limited.error).toContain('rate limit');
  });
});

// ═══ Subscription lifecycle (ownership) ═════════════════════════════

describe('subscription management', () => {
  it('saves a subscription under the owning user and replaces by endpoint', async () => {
    mockDb.notificationPreferences.findUnique.mockResolvedValue(null);
    await savePushSubscription(
      'user-1',
      { endpoint: 'https://push.example.com/sub/1', keys: { p256dh: 'a', auth: 'b' } },
      'ua'
    );
    expect(mockDb.notificationPreferences.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ userId: 'user-1', pushEnabled: true }),
      })
    );

    // Existing prefs → replace by endpoint, keep list length 1.
    mockDb.notificationPreferences.findUnique.mockResolvedValue(
      storedPrefs({
        pushSubscriptions: JSON.stringify([
          { endpoint: 'https://push.example.com/sub/1', keys: { p256dh: 'a', auth: 'b' } },
        ]),
      })
    );
    await savePushSubscription('user-1', {
      endpoint: 'https://push.example.com/sub/1',
      keys: { p256dh: 'c', auth: 'd' },
    });
    const updateArgs = mockDb.notificationPreferences.update.mock.calls[0][0];
    const stored = JSON.parse(updateArgs.data.pushSubscriptions);
    expect(stored).toHaveLength(1);
    expect(stored[0].keys.p256dh).toBe('c');
  });

  it('unsubscribe removes only that endpoint and flips pushEnabled when empty', async () => {
    // Stateful prefs row so successive removals see prior updates.
    let prefs = storedPrefs({
      pushSubscriptions: JSON.stringify([
        { endpoint: 'https://push.example.com/sub/1', keys: { p256dh: 'a', auth: 'b' } },
        { endpoint: 'https://push.example.com/sub/2', keys: { p256dh: 'a', auth: 'b' } },
      ]),
    });
    mockDb.notificationPreferences.findUnique.mockImplementation(async () => prefs);
    mockDb.notificationPreferences.update.mockImplementation(
      async ({ data }: { data: Record<string, unknown> }) => {
        prefs = { ...prefs, ...data } as typeof prefs;
        return prefs;
      }
    );
    await removePushSubscription('user-1', 'https://push.example.com/sub/1');
    expect(JSON.parse(prefs.pushSubscriptions as string)).toHaveLength(1);
    expect(prefs.pushEnabled).toBe(true);

    await removePushSubscription('user-1', 'https://push.example.com/sub/2');
    expect(JSON.parse(prefs.pushSubscriptions as string)).toHaveLength(0);
    expect(prefs.pushEnabled).toBe(false);
  });

  it('lists subscriptions for the owning user only (tenant scope by userId)', async () => {
    mockDb.notificationPreferences.findUnique.mockImplementation(async ({ where }: any) =>
      where.userId === 'user-1'
        ? withSubscription({}, makeSubscriber())
        : null
    );
    const subs = await getPushSubscriptions('user-1');
    expect(subs).toHaveLength(1);
    expect(subs[0].userId).toBe('user-1');
    expect(await getPushSubscriptions('user-2')).toHaveLength(0);
  });
});

// ═══ Notification-engine wiring (privacy controls) ═════════════════

describe('dispatchToChannels — push wiring + privacy controls', () => {
  it('includes the push channel when pushEnabled and audits the delivery', async () => {
    const vapid = makeVapidKeys();
    configurePush(vapid);
    const subscriber = makeSubscriber();
    mockDb.notificationPreferences.findUnique.mockResolvedValue(
      withSubscription({}, subscriber)
    );

    const channels = await dispatchToChannels(
      'user-1',
      { id: 'n-1', title: 'Deal won', message: 'Acme closed', type: 'deal_won' },
      withSubscription({}, subscriber)
    );
    expect(channels).toContain('push');
    // The push send ran (fire-and-forget) — give the microtask queue a beat.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetchCalls.length).toBeGreaterThanOrEqual(1);
    // Audit (engine format: details carries the channel as JSON).
    const auditCall = mockDb.auditLog.create.mock.calls.find(
      (call: Array<{ data?: { action?: string } }>) =>
        call[0]?.data?.action === 'notification_sent'
    ) as Array<{ data: { action: string; details: string } }> | undefined;
    expect(auditCall).toBeTruthy();
    expect(auditCall?.[0].data.details).toContain('"channel":"push"');
  });

  it('excludes push when pushEnabled is false (privacy opt-out)', async () => {
    configurePush(makeVapidKeys());
    const prefs = storedPrefs({ pushEnabled: false });
    const channels = await dispatchToChannels(
      'user-1',
      { id: 'n-1', title: 't', message: 'm', type: 'system' },
      prefs
    );
    expect(channels).not.toContain('push');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(fetchCalls).toHaveLength(0);
  });

  it('honors type-specific push overrides (typePreferences)', async () => {
    configurePush(makeVapidKeys());
    const subscriber = makeSubscriber();
    const prefs = withSubscription(
      { typePreferences: JSON.stringify({ deal_won: { push: false } }) },
      subscriber
    );
    const channels = await dispatchToChannels(
      'user-1',
      { id: 'n-1', title: 't', message: 'm', type: 'deal_won' },
      prefs
    );
    expect(channels).not.toContain('push');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(fetchCalls).toHaveLength(0);
  });

  it('DND suppresses the push channel (and all external channels)', async () => {
    configurePush(makeVapidKeys());
    const subscriber = makeSubscriber();
    const prefs = withSubscription(
      { dndStartTime: '00:00', dndEndTime: '23:59', dndTimezone: 'UTC' },
      subscriber
    );
    const channels = await dispatchToChannels(
      'user-1',
      { id: 'n-1', title: 't', message: 'm', type: 'system' },
      prefs
    );
    expect(channels).toEqual(['in_app']);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(fetchCalls).toHaveLength(0);
  });
});
