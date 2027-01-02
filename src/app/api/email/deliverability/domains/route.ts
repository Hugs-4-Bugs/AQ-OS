// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET /api/email/deliverability/domains (NEW-02, #208)
//
// SPF / DKIM / DMARC visibility for up to 10 sending domains.
// Session-authenticated. The node dns.promises.Resolver is injected
// EXPLICITLY here (production wiring) — the service itself performs
// no network I/O, so tests can inject fakes.
//
// This is DNS VISIBILITY, not certification: a passing lookup is not
// proof of inbox ownership or deliverability. Mailbox warmup is NOT
// implemented (no authorized provider contract) — stated in every
// response. DNS failures surface as status 'unknown' with the reason.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { promises as dns } from 'dns';
import { withAuth } from '@/lib/auth-middleware';
import { getSenderDomainsHealth, isValidDomainName } from '@/lib/email/sender-domain-auth-service';

const MAX_DOMAINS = 10;

export async function GET(request: NextRequest) {
  return withAuth(request, async (user) => {
    try {
      const { searchParams } = new URL(request.url);
      const domainsParam = searchParams.get('domains') ?? '';
      const domains = Array.from(
        new Set(
          domainsParam
            .split(',')
            .map((domain) => domain.trim())
            .filter(Boolean)
        )
      );

      if (domains.length === 0) {
        return NextResponse.json(
          { error: 'Provide one or more domains via ?domains=example.com,other.example' },
          { status: 400 }
        );
      }
      if (domains.length > MAX_DOMAINS) {
        return NextResponse.json(
          { error: `Too many domains — the endpoint checks at most ${MAX_DOMAINS} per request.` },
          { status: 400 }
        );
      }

      const invalid = domains.filter((domain) => !isValidDomainName(domain));
      if (invalid.length > 0) {
        return NextResponse.json(
          {
            error: 'Invalid domain name(s) — only plain domain names (letters, digits, hyphens, dots) are accepted.',
            invalid,
          },
          { status: 400 }
        );
      }

      // Production wiring: node's real DNS resolver, passed explicitly.
      const resolver = new dns.Resolver();

      const health = await getSenderDomainsHealth(domains, { resolver });

      return NextResponse.json({
        results: health.results,
        summary: health.summary,
      });
    } catch (error) {
      console.error('[GET /api/email/deliverability/domains] Error:', error);
      return NextResponse.json(
        { error: 'Failed to check domain authentication records.' },
        { status: 500 }
      );
    }
  });
}
