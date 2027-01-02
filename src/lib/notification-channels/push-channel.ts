/**
 * AcquisitionOS — Push Notification Channel
 * Sends browser push notifications via the Web Push protocol (WAP-04)
 *
 * Features:
 * - VAPID key management (env-provided keys; generation helper)
 * - Push subscription management (save/delete/query, ownership = userId)
 * - RFC 8291 payload encryption (aes128gcm content coding, ECDH P-256
 *   + HKDF + AES-128-GCM) — REAL Web Push encryption; push services
 *   reject unencrypted bodies
 * - RFC 8292 VAPID authorization (ES256 JWT Authorization header)
 * - Expired subscription handling (404/410 → cleanup)
 * - Rate limiting: 30 push notifications per hour per user
 */

import { db } from '@/lib/db';
import crypto from 'crypto';

// ===== TYPES =====

export interface PushSubscriptionRecord {
  id: string;
  userId: string;
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
  userAgent?: string;
  createdAt: Date;
}

export interface PushSendResult {
  sent: boolean;
  error?: string;
  failedSubscriptions?: string[]; // endpoint URLs that failed
}

// ===== VAPID KEY MANAGEMENT =====

/**
 * Get or generate VAPID keys for push notifications.
 * If VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY are set in env, use them.
 * Otherwise push notifications are disabled (honest failure, never faked).
 */
function getVapidKeys(): { publicKey: string; privateKey: string } | null {
  const publicKey = process.env.VAPID_PUBLIC_KEY;
  const privateKey = process.env.VAPID_PRIVATE_KEY;

  if (publicKey && privateKey) {
    return { publicKey, privateKey };
  }

  // No VAPID keys configured — push notifications are disabled
  return null;
}

/**
 * Generate VAPID keys (for setup/dev use).
 * Returns { publicKey, privateKey } as base64url strings:
 *   publicKey  — 65-byte uncompressed P-256 point (0x04 || x || y)
 *   privateKey — 32-byte scalar
 * (Bug fix [W4-A]: the previous DER-tail extraction picked bytes out
 * of the embedded public key inside the PKCS8 envelope — the JWK
 * export yields the correct scalar.)
 */
export function generateVapidKeys(): { publicKey: string; privateKey: string } {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'P-256',
    publicKeyEncoding: { type: 'spki', format: 'jwk' },
    privateKeyEncoding: { type: 'pkcs8', format: 'jwk' },
  }) as {
    publicKey: { x: string; y: string };
    privateKey: { d: string };
  };

  const rawPublic = Buffer.concat([
    Buffer.from([0x04]),
    Buffer.from(publicKey.x, 'base64url'),
    Buffer.from(publicKey.y, 'base64url'),
  ]);

  return {
    publicKey: rawPublic.toString('base64url'),
    privateKey: Buffer.from(privateKey.d, 'base64url').toString('base64url'),
  };
}

// ===== SUBSCRIPTION MANAGEMENT =====

/**
 * Save a push subscription for a user (ownership: the authenticated
 * user the subscription is saved under — see the /api/notifications/
 * push/subscribe route which resolves it from the session).
 * Called when the browser registers for push notifications.
 */
export async function savePushSubscription(
  userId: string,
  subscription: {
    endpoint: string;
    keys: { p256dh: string; auth: string };
  },
  userAgent?: string
): Promise<{ success: boolean; error?: string }> {
  try {
    // Store subscriptions in NotificationPreferences.pushSubscriptions (JSON array)
    const prefs = await db.notificationPreferences.findUnique({ where: { userId } });
    if (!prefs) {
        await db.notificationPreferences.create({
          data: {
            userId,
            pushEnabled: true,
            pushSubscriptions: JSON.stringify([{
              endpoint: subscription.endpoint,
              keys: subscription.keys,
              userAgent: userAgent || null,
              createdAt: new Date().toISOString(),
            }]),
          },
        });
      } else {
        // Add to existing pushSubscriptions array
        let subs: Array<{ endpoint: string; keys: { p256dh: string; auth: string }; userAgent: string | null; createdAt: string }> = [];
        try {
          subs = JSON.parse((prefs as Record<string, unknown>).pushSubscriptions as string || '[]');
        } catch { subs = []; }

        // Replace if same endpoint exists, otherwise add
        const idx = subs.findIndex(s => s.endpoint === subscription.endpoint);
        const newSub = {
          endpoint: subscription.endpoint,
          keys: subscription.keys,
          userAgent: userAgent || null,
          createdAt: new Date().toISOString(),
        };
        if (idx >= 0) subs[idx] = newSub;
        else subs.push(newSub);

        await db.notificationPreferences.update({
          where: { userId },
          data: {
            pushEnabled: true,
            pushSubscriptions: JSON.stringify(subs),
          },
        });
    }

    return { success: true };
  } catch (error) {
    console.error('[PushChannel] Failed to save subscription:', error);
    return { success: false, error: 'Failed to save push subscription' };
  }
}

/**
 * Remove a push subscription (unsubscription path — the owner removes
 * their own subscription; see the subscribe route's unsubscribe action).
 */
export async function removePushSubscription(
  userId: string,
  endpoint: string
): Promise<void> {
  try {
    const prefs = await db.notificationPreferences.findUnique({ where: { userId } });
    if (!prefs) return;

    let subs: Array<{ endpoint: string }> = [];
    try {
      subs = JSON.parse((prefs as Record<string, unknown>).pushSubscriptions as string || '[]');
    } catch { return; }

    subs = subs.filter(s => s.endpoint !== endpoint);

    await db.notificationPreferences.update({
      where: { userId },
      data: {
        pushSubscriptions: JSON.stringify(subs),
        pushEnabled: subs.length > 0,
      },
    });
  } catch (error) {
    console.error('[PushChannel] Failed to remove subscription:', error);
  }
}

/**
 * Get all push subscriptions for a user.
 */
export async function getPushSubscriptions(userId: string): Promise<PushSubscriptionRecord[]> {
  try {
    const prefs = await db.notificationPreferences.findUnique({ where: { userId } });
    if (!prefs) return [];

    let subs: PushSubscriptionRecord[] = [];
    try {
      const raw = JSON.parse((prefs as Record<string, unknown>).pushSubscriptions as string || '[]');
      subs = raw.map((s: Record<string, unknown>, i: number) => ({
        id: `push_${userId}_${i}`,
        userId,
        endpoint: s.endpoint as string,
        keys: s.keys as { p256dh: string; auth: string },
        userAgent: (s.userAgent as string) || undefined,
        createdAt: new Date(s.createdAt as string),
      }));
    } catch { return []; }

    return subs;
  } catch (error) {
    console.error('[PushChannel] Failed to get subscriptions:', error);
    return [];
  }
}

// ===== RATE LIMITING =====

const pushRateLimits: Map<string, number[]> = new Map();
const PUSH_RATE_LIMIT = 30; // 30 per hour
const PUSH_RATE_WINDOW = 60 * 60 * 1000; // 1 hour

function checkPushRateLimit(userId: string): boolean {
  const now = Date.now();
  const timestamps = pushRateLimits.get(userId) || [];
  const recent = timestamps.filter((t: number) => now - t < PUSH_RATE_WINDOW);

  if (recent.length >= PUSH_RATE_LIMIT) {
    pushRateLimits.set(userId, recent);
    return false;
  }

  recent.push(now);
  pushRateLimits.set(userId, recent);
  return true;
}

// ===== WEB PUSH PROTOCOL (RFC 8291 + RFC 8292) =====

function base64url(buffer: Buffer): string {
  return buffer.toString('base64url');
}

/** Parse a raw (uncompressed, 0x04-prefixed) P-256 public key. */
function parseRawPublicKey(rawBase64url: string): { x: Buffer; y: Buffer } {
  const raw = Buffer.from(rawBase64url, 'base64url');
  if (raw.length !== 65 || raw[0] !== 0x04) {
    throw new Error('Invalid P-256 public key (expected 65-byte uncompressed point)');
  }
  return { x: raw.subarray(1, 33), y: raw.subarray(33, 65) };
}

/** Import the VAPID private key (base64url raw scalar) + public key. */
function importVapidKeys(publicKey: string, privateKey: string): {
  privateKeyObj: crypto.KeyObject;
  publicRaw: Buffer;
} {
  const { x, y } = parseRawPublicKey(publicKey);
  const d = Buffer.from(privateKey, 'base64url');
  if (d.length !== 32) {
    throw new Error('Invalid VAPID private key (expected 32-byte scalar)');
  }
  const privateKeyObj = crypto.createPrivateKey({
    key: { kty: 'EC', crv: 'P-256', x: base64url(x), y: base64url(y), d: base64url(d) },
    format: 'jwk',
  });
  return { privateKeyObj, publicRaw: Buffer.concat([Buffer.from([0x04]), x, y]) };
}

/** Convert a DER ECDSA signature to the raw r||s (64 bytes) form. */
function derToRawSignature(der: Buffer): Buffer {
  let offset = 0;
  if (der[offset++] !== 0x30) throw new Error('Invalid DER signature');
  offset += 1; // skip the total-length byte (content follows)
  if (der[offset++] !== 0x02) throw new Error('Invalid DER signature');
  const rLen = der[offset++];
  const r = der.subarray(offset, offset + rLen);
  offset += rLen;
  if (der[offset++] !== 0x02) throw new Error('Invalid DER signature');
  const sLen = der[offset++];
  const s = der.subarray(offset, offset + sLen);
  // Strip possible leading zero padding, then left-pad to 32 bytes.
  const rPadded = Buffer.concat([Buffer.alloc(32 - Math.min(32, r.length)), r.subarray(Math.max(0, r.length - 32))]);
  const sPadded = Buffer.concat([Buffer.alloc(32 - Math.min(32, s.length)), s.subarray(Math.max(0, s.length - 32))]);
  return Buffer.concat([rPadded, sPadded]);
}

/**
 * RFC 8292 VAPID Authorization header value: a signed ES256 JWT.
 * `vapid t=<jwt>, k=<base64url public key>`
 */
export function buildVapidAuthorizationHeader(params: {
  endpoint: string;
  publicKey: string;
  privateKey: string;
  subject?: string;
  now?: number;
}): string {
  const { privateKeyObj, publicRaw } = importVapidKeys(params.publicKey, params.privateKey);
  const now = params.now ?? Date.now();
  const header = base64url(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const payload = base64url(
    Buffer.from(
      JSON.stringify({
        aud: new URL(params.endpoint).origin,
        exp: Math.floor(now / 1000) + 12 * 60 * 60,
        sub: params.subject || process.env.VAPID_SUBJECT || 'mailto:admin@acquisitionos.local',
      })
    )
  );
  const signingInput = Buffer.from(`${header}.${payload}`);
  const derSignature = crypto.sign('SHA256', signingInput, privateKeyObj);
  const rawSignature = derToRawSignature(derSignature);
  return `vapid t=${header}.${payload}.${base64url(rawSignature)}, k=${base64url(publicRaw)}`;
}

/**
 * RFC 8291 aes128gcm content coding: encrypt the payload for one
 * subscription using the subscription's p256dh + auth keys.
 * Returns the full body (16-byte salt | 4-byte rs | keyid len+key |
 * AES-128-GCM ciphertext).
 */
export function encryptPayloadAes128Gcm(
  payload: string,
  subscriptionKeys: { p256dh: string; auth: string },
  salt: Buffer = crypto.randomBytes(16)
): { body: Buffer; appServerPublicRaw: Buffer } {
  // Application server ephemeral key pair.
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const appServerPublicRaw = ecdh.getPublicKey(); // 65 bytes uncompressed

  // Shared secret with the subscription public key.
  const { x: sx, y: sy } = parseRawPublicKey(subscriptionKeys.p256dh);
  const subscriberPublicRaw = Buffer.concat([Buffer.from([0x04]), sx, sy]);
  const ecdhSecret = ecdh.computeSecret(subscriberPublicRaw);

  // HKDF per RFC 8291.
  const authSecret = Buffer.from(subscriptionKeys.auth, 'base64url');
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), appServerPublicRaw]);
  const prkKey = Buffer.from(crypto.hkdfSync('sha256', ecdhSecret, authSecret, keyInfo, 32));
  const cek = Buffer.from(
    crypto.hkdfSync('sha256', prkKey, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16)
  );
  const nonce = Buffer.from(
    crypto.hkdfSync('sha256', prkKey, salt, Buffer.from('Content-Encoding: nonce\0'), 12)
  );

  // aes128gcm record: content || 0x02 delimiter (single record, no padding).
  const plaintext = Buffer.concat([Buffer.from(payload, 'utf8'), Buffer.from([0x02])]);
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();

  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(Math.max(plaintext.length + 16, 18), 0); // record size ≥ content+tag
  const keyId = Buffer.concat([Buffer.from([appServerPublicRaw.length]), appServerPublicRaw]);
  return {
    body: Buffer.concat([salt, rs, keyId, ciphertext, tag]),
    appServerPublicRaw,
  };
}

// ===== NOTIFICATION DISPATCH =====

/**
 * Send a push notification to all of a user's browser subscriptions
 * using the REAL Web Push protocol:
 *   - RFC 8291: payload encrypted with the subscription's keys
 *     (aes128gcm content coding) — never plaintext
 *   - RFC 8292: VAPID ES256 JWT Authorization header
 *   - POST to each subscription endpoint with TTL + Urgency
 *   - 404/410 (expired/revoked subscriptions) → cleanup
 */
export async function sendPushNotification(params: {
  userId: string;
  title: string;
  message: string;
  type: string;
  actionUrl?: string;
  icon?: string;
}): Promise<PushSendResult> {
  const vapidKeys = getVapidKeys();

  if (!vapidKeys) {
    return { sent: false, error: 'Push notifications not configured (missing VAPID keys)' };
  }

  // Rate limit check
  if (!checkPushRateLimit(params.userId)) {
    return { sent: false, error: 'Push notification rate limit exceeded' };
  }

  // Get all subscriptions
  const subscriptions = await getPushSubscriptions(params.userId);

  if (subscriptions.length === 0) {
    return { sent: false, error: 'No push subscriptions registered' };
  }

  const failedEndpoints: string[] = [];
  let successCount = 0;

  // Build notification payload
  const payload = JSON.stringify({
    title: params.title,
    body: params.message,
    type: params.type,
    actionUrl: params.actionUrl || null,
    icon: params.icon || '/icons/icon-192x192.png',
    timestamp: Date.now(),
    data: { type: params.type, actionUrl: params.actionUrl },
  });

  for (const sub of subscriptions) {
    try {
      // RFC 8291: encrypt the payload for THIS subscription.
      let body: Buffer;
      let appServerPublicRaw: Buffer;
      try {
        const encrypted = encryptPayloadAes128Gcm(payload, sub.keys);
        body = encrypted.body;
        appServerPublicRaw = encrypted.appServerPublicRaw;
      } catch (error) {
        // Malformed subscription keys — treat as a failed subscription.
        console.error('[PushChannel] Payload encryption failed:', error);
        failedEndpoints.push(sub.endpoint);
        continue;
      }

      // RFC 8292: VAPID authorization header.
      let authorization: string;
      try {
        authorization = buildVapidAuthorizationHeader({
          endpoint: sub.endpoint,
          publicKey: vapidKeys.publicKey,
          privateKey: vapidKeys.privateKey,
        });
      } catch (error) {
        console.error('[PushChannel] VAPID header build failed:', error);
        failedEndpoints.push(sub.endpoint);
        continue;
      }

      const response = await fetch(sub.endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Encoding': 'aes128gcm',
          'TTL': '86400',
          'Urgency': 'normal',
          'Authorization': authorization,
          'Crypto-Key': `p256dh=${base64url(appServerPublicRaw)}`,
        },
        body: new Uint8Array(body),
      });

      if (response.ok || response.status === 201) {
        successCount++;
      } else if (response.status === 404 || response.status === 410) {
        // Subscription expired or revoked — clean up
        failedEndpoints.push(sub.endpoint);
        await removePushSubscription(params.userId, sub.endpoint);
      } else {
        failedEndpoints.push(sub.endpoint);
      }
    } catch (error) {
      failedEndpoints.push(sub.endpoint);
    }
  }

  return {
    sent: successCount > 0,
    failedSubscriptions: failedEndpoints.length > 0 ? failedEndpoints : undefined,
  };
}
