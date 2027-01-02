// ═══════════════════════════════════════════════════════════════════
// Regression tests: GET /api/gmail/tracking/click — open-redirect
// protection (W1-FIX 3a).
//
// The ?url= parameter is fully attacker-controllable. The route may
// ONLY redirect to absolute http(s) URLs on the allowlist (app origin +
// GMAIL_TRACKING_ALLOWED_DOMAINS); every other target must fail closed
// with 400 — including on the invalid-id and error paths.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const { decodeTrackingIdMock, handleClickMock } = vi.hoisted(() => ({
  decodeTrackingIdMock: vi.fn(),
  handleClickMock: vi.fn().mockResolvedValue({ success: true, redirectUrl: '' }),
}));

vi.mock('@/lib/gmail-tracking-service', () => ({
  decodeTrackingId: decodeTrackingIdMock,
  handleClickTracking: handleClickMock,
}));

import { GET } from '@/app/api/gmail/tracking/click/route';

function b64url(url: string): string {
  return Buffer.from(url).toString('base64url');
}

function clickRequest(query: string): NextRequest {
  return new NextRequest(`http://localhost:3000/api/gmail/tracking/click${query}`, {
    method: 'GET',
  }) as unknown as NextRequest;
}

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.GMAIL_TRACKING_ALLOWED_DOMAINS;
  delete process.env.GMAIL_TRACKING_BASE_URL;
  delete process.env.NEXT_PUBLIC_APP_URL;
  delete process.env.APP_URL;
  delete process.env.NEXTAUTH_URL;
  handleClickMock.mockResolvedValue({ success: true, redirectUrl: '' });
});

describe('GET /api/gmail/tracking/click — open-redirect allowlist', () => {
  it('redirects to an allowlisted app-origin URL with a valid tracking id', async () => {
    decodeTrackingIdMock.mockReturnValue({ messageId: 'm1', eventType: 'click' });
    const res = await GET(clickRequest(`?id=valid&url=${b64url('http://localhost:3000/pricing')}`));
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toBe('http://localhost:3000/pricing');
    expect(handleClickMock).toHaveBeenCalledTimes(1);
  });

  it('allows a configured workspace domain (and its subdomains)', async () => {
    process.env.GMAIL_TRACKING_ALLOWED_DOMAINS = 'Acme-Agency.example, good.example';
    decodeTrackingIdMock.mockReturnValue({ messageId: 'm1', eventType: 'click' });
    const res = await GET(clickRequest(`?id=valid&url=${b64url('https://www.ACME-AGENCY.example/deal')}`));
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toBe('https://www.acme-agency.example/deal');
    const sub = await GET(clickRequest(`?id=valid&url=${b64url('https://sub.good.example/')}`));
    expect(sub.status).toBe(307);
  });

  it.each([
    ['absolute external http url', 'http://evil.example/steal'],
    ['absolute external https url', 'https://evil.example/steal'],
    ['javascript scheme', 'javascript:alert(1)'],
    ['data scheme', 'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg=='],
    ['relative path', '/api/admin/secrets'],
    ['protocol-relative url', '//evil.example/steal'],
    ['credentialed app url', 'http://user:pass@localhost:3000/'],
    ['non-hierarchical', 'mailto:someone@example.com'],
  ])('rejects %s with 400 (fail closed)', async (_label, target) => {
    decodeTrackingIdMock.mockReturnValue({ messageId: 'm1', eventType: 'click' });
    const res = await GET(clickRequest(`?id=valid&url=${b64url(target)}`));
    expect(res.status).toBe(400);
    expect(res.headers.get('location')).toBeNull();
    expect(handleClickMock).not.toHaveBeenCalled();
  });

  it('rejects a same-host DIFFERENT-ORIGIN port (origin mismatch)', async () => {
    decodeTrackingIdMock.mockReturnValue({ messageId: 'm1', eventType: 'click' });
    const res = await GET(clickRequest(`?id=valid&url=${b64url('http://localhost:3001/')}`));
    expect(res.status).toBe(400);
  });

  it('invalid tracking id + allowlisted url → still redirects (recipient not stranded)', async () => {
    decodeTrackingIdMock.mockReturnValue(null);
    const res = await GET(clickRequest(`?id=bogus&url=${b64url('http://localhost:3000/pricing')}`));
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toBe('http://localhost:3000/pricing');
    expect(handleClickMock).not.toHaveBeenCalled();
  });

  it('invalid tracking id + attacker url → 400, never redirects', async () => {
    decodeTrackingIdMock.mockReturnValue(null);
    const res = await GET(clickRequest(`?id=bogus&url=${b64url('https://evil.example/steal')}`));
    expect(res.status).toBe(400);
    expect(res.headers.get('location')).toBeNull();
  });

  it('missing url → 400; undecodable url → 400; missing id → 400', async () => {
    decodeTrackingIdMock.mockReturnValue({ messageId: 'm1', eventType: 'click' });
    expect((await GET(clickRequest('?id=valid'))).status).toBe(400);
    expect((await GET(clickRequest('?id=valid&url=%%%not-base64'))).status).toBe(400);
    expect((await GET(clickRequest(`?url=${b64url('http://localhost:3000/x')}`))).status).toBe(400);
  });
});
