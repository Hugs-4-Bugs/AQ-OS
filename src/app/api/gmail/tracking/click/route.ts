// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET /api/gmail/tracking/click
// Phase 9: Gmail Integration — Email Click Tracking Redirect
// NO withAuth — user clicks link in email
// ═══════════════════════════════════════════════════════════════════
//
// OPEN-REDIRECT PROTECTION (security, fail closed):
// The `?url=` parameter is fully attacker-controllable. This endpoint
// may ONLY redirect to absolute http/https URLs on an allowlist:
//   1. the app origin — the origin serving this request, plus the
//      origins configured via GMAIL_TRACKING_BASE_URL /
//      NEXT_PUBLIC_APP_URL / APP_URL / NEXTAUTH_URL; and
//   2. workspace/deployment-configured domains — comma-separated
//      hostnames in GMAIL_TRACKING_ALLOWED_DOMAINS (an entry matches
//      the exact host and its subdomains).
// Every other target is rejected with 400 — including on the
// invalid-id and error paths, which previously redirected to any
// attacker-supplied value. Non-http(s) schemes, relative URLs,
// userinfo-bearing URLs, and undecodable values always fail closed.

import { NextRequest, NextResponse } from 'next/server';
import { handleClickTracking, decodeTrackingId } from '@/lib/gmail-tracking-service';

const MAX_REDIRECT_URL_LENGTH = 2048;

/** Origins the deployment itself runs on (scheme + host [+ port]). */
function configuredAppOrigins(): string[] {
  const candidates = [
    process.env.GMAIL_TRACKING_BASE_URL,
    process.env.NEXT_PUBLIC_APP_URL,
    process.env.APP_URL,
    process.env.NEXTAUTH_URL,
  ];
  const origins = new Set<string>();
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      origins.add(new URL(candidate).origin.toLowerCase());
    } catch {
      // Malformed env config is ignored — never widens the allowlist.
    }
  }
  return [...origins];
}

/** Hostnames additionally allowed by the workspace/deployment config. */
function configuredAllowedDomains(): string[] {
  return (process.env.GMAIL_TRACKING_ALLOWED_DOMAINS || '')
    .split(',')
    .map((d) => d.trim().toLowerCase())
    .filter((d) => d.length > 0 && d.includes('.'));
}

/**
 * Validate a decoded redirect target against the allowlist.
 * Returns the parsed absolute http(s) URL, or null when the target
 * must be rejected (fail closed).
 */
function validateRedirectTarget(
  rawUrl: string,
  requestOrigin: string
): URL | null {
  if (!rawUrl || rawUrl.length > MAX_REDIRECT_URL_LENGTH) return null;

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }

  // Absolute http/https only — no javascript:, data:, mailto:, or
  // protocol-relative tricks.
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  // Credentialed redirects are never allowed.
  if (parsed.username || parsed.password) return null;

  const origin = parsed.origin.toLowerCase();
  const host = parsed.hostname.toLowerCase();

  // 1. App origin (the origin serving this request + configured origins).
  if (origin === requestOrigin.toLowerCase()) return parsed;
  if (configuredAppOrigins().includes(origin)) return parsed;

  // 2. Workspace-configured domains — exact host or a subdomain of it.
  for (const domain of configuredAllowedDomains()) {
    if (host === domain || host.endsWith(`.${domain}`)) return parsed;
  }

  return null;
}

/** Decode the base64url `?url=` parameter; null when absent/undecodable. */
function decodeUrlParam(encodedUrl: string | null): string | null {
  if (!encodedUrl) return null;
  try {
    const decoded = Buffer.from(encodedUrl, 'base64url').toString('utf-8');
    return decoded.length > 0 ? decoded : null;
  } catch {
    return null;
  }
}

function rejectedRedirect(): NextResponse {
  return NextResponse.json(
    { error: 'Redirect URL is not allowed' },
    { status: 400 }
  );
}

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const id = searchParams.get('id');

    if (!id) {
      return NextResponse.json(
        { error: 'Missing tracking ID' },
        { status: 400 }
      );
    }

    const requestOrigin = request.nextUrl.origin;

    // Decode and validate the redirect target FIRST — no code path below
    // may ever redirect to an unvalidated value.
    const target = validateRedirectTarget(decodeUrlParam(searchParams.get('url')) ?? '', requestOrigin);

    // Decode the tracking ID
    const decoded = decodeTrackingId(id);

    if (!decoded || decoded.eventType !== 'click') {
      // Invalid tracking ID — fail closed: only an ALLOWLISTED target may
      // still be used so the recipient is not stranded; everything else
      // is rejected (this previously redirected to ANY attacker URL).
      if (!target) return rejectedRedirect();
      return NextResponse.redirect(target);
    }

    if (!target) {
      // Missing, undecodable, or non-allowlisted redirect target.
      return rejectedRedirect();
    }

    // Get request metadata
    const ip = request.headers.get('x-forwarded-for') ||
               request.headers.get('x-real-ip') ||
               'unknown';

    // Process the click tracking asynchronously (don't block the redirect)
    handleClickTracking(decoded.messageId, target.toString(), ip).catch(err => {
      console.error('[Gmail Tracking Click] Error handling click tracking:', err);
    });

    // Redirect to the validated original URL
    return NextResponse.redirect(target);
  } catch (error) {
    console.error('[Gmail Tracking Click] Error:', error);
    // Fail closed — no redirect on unexpected errors.
    return NextResponse.json(
      { error: 'Tracking redirect failed' },
      { status: 500 }
    );
  }
}
