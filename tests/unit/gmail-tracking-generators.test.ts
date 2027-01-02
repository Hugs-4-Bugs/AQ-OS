// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: Gmail tracking URL generators
//
// The generators previously emitted legacy /api/gmail/track/* paths
// while the actual routes live at /api/gmail/tracking/*. These tests
// pin the generators to the REAL routes and verify the pixel id
// round-trips through decodeTrackingId. The service reads the base
// URL at import time, so the env var is set BEFORE the dynamic
// import in beforeAll.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, beforeAll } from 'vitest';

const BASE = 'https://app.example.test';
let generateTrackingPixel: (messageId: string) => string;
let generateClickTrackingUrl: (messageId: string, url: string) => string;
let decodeTrackingId: (trackingId: string) => { messageId: string; eventType: 'open' | 'click' } | null;

beforeAll(async () => {
  process.env.GMAIL_TRACKING_BASE_URL = BASE;
  const svc = await import('@/lib/gmail-tracking-service');
  generateTrackingPixel = svc.generateTrackingPixel;
  generateClickTrackingUrl = svc.generateClickTrackingUrl;
  decodeTrackingId = svc.decodeTrackingId;
});

describe('gmail tracking URL generators (repointed paths)', () => {
  it('generateTrackingPixel targets the pixel route with the signed id as path param', () => {
    const url = generateTrackingPixel('msg-1');
    expect(url).toMatch(/^https:\/\/app\.example\.test\/api\/gmail\/tracking\/pixel\//);
    expect(url).not.toContain('/api/gmail/track/open');
    expect(url).not.toContain('?id=');
  });

  it('generateClickTrackingUrl targets the click route with id + url params', () => {
    const url = generateClickTrackingUrl('msg-1', 'https://app.example.test/pricing');
    expect(url.startsWith(`${BASE}/api/gmail/tracking/click?id=`)).toBe(true);
    expect(url).not.toContain('/api/gmail/track/click');
  });

  it('the generated pixel id round-trips through decodeTrackingId', () => {
    const url = generateTrackingPixel('msg-roundtrip');
    const id = url.split('/pixel/')[1];
    const decoded = decodeTrackingId(id);
    expect(decoded).toEqual({ messageId: 'msg-roundtrip', eventType: 'open' });
  });

  it('the generated click id round-trips with eventType click', () => {
    const url = generateClickTrackingUrl('msg-click', 'https://app.example.test/x');
    const id = new URL(url).searchParams.get('id') ?? '';
    const decoded = decodeTrackingId(id);
    expect(decoded).toEqual({ messageId: 'msg-click', eventType: 'click' });
  });
});
