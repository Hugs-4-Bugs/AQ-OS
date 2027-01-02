// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Provider Connection Test API
// POST /api/settings/provider-credentials/[provider]/test
//
// Tests the workspace credential with the provider's REAL validation
// path where one exists at zero/known cost, and records the result
// (lastValidatedAt / lastValidationError / status) on the credential
// row. Honest behavior per provider:
//   - apollo          → official credit-free /users/api_profile check
//   - companies_house → Public Data API minimal search (free tier)
//   - hunter          → key FORMAT check only (a real domain search
//                       spends paid credits — never without explicit
//                       user action; message says so)
//   - millionverifier → key FORMAT check only (a real verification
//                       spends a credit — never on a connection test)
// Never exposes the credential value; stores only a safe message.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { db } from '@/lib/db';
import {
  resolveProviderCredential,
  markWorkspaceCredentialValidated,
  assertProviderCallAllowed,
} from '@/lib/integrations/provider-credentials';
import { validateApolloApiKey } from '@/lib/lead-discovery/apollo-people';

function looksLikeApiKey(key: string, minLen = 10): boolean {
  return key.trim().length >= minLen && !/\s/.test(key.trim());
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ provider: string }> }
) {
  return withAuth(request, async (user) => {
    try {
      if (!user.orgId) {
        return NextResponse.json(
          { error: 'You are not part of a workspace' },
          { status: 400 },
        );
      }
      const membership = await db.orgMember.findFirst({
        where: { orgId: user.orgId, userId: user.id, status: 'active' },
        select: { role: true },
      });
      if (!membership || !['owner', 'admin'].includes(membership.role)) {
        return NextResponse.json(
          { error: 'Only workspace owners and admins can test provider credentials' },
          { status: 403 },
        );
      }

      const { provider } = await params;

      // The connection test itself is a provider call — respect the
      // workspace budget/enablement guard for providers where it is live.
      const decision = await assertProviderCallAllowed({ provider, orgId: user.orgId });
      if (!decision.allowed) {
        return NextResponse.json({ error: decision.message, code: decision.reason }, { status: 409 });
      }

      const resolved = await resolveProviderCredential({ provider, orgId: user.orgId });
      if (!resolved.apiKey) {
        return NextResponse.json({
          connected: false,
          source: resolved.source,
          message: `No ${provider} credential configured for this workspace (and no platform default). Save a credential first.`,
        });
      }

      let connected = false;
      let message = '';
      switch (provider) {
        case 'apollo': {
          const validation = await validateApolloApiKey(resolved.apiKey);
          connected = validation.valid;
          message = validation.message;
          break;
        }
        case 'companies_house': {
          // Public Data API search — free tier, minimal query.
          try {
            const res = await fetch(
              'https://api.company-information.service.gov.uk/search/companies?q=a&items_per_page=1',
              {
                headers: { Authorization: `Basic ${Buffer.from(resolved.apiKey + ':').toString('base64')}` },
                signal: AbortSignal.timeout(12_000),
              },
            );
            if (res.status === 401) {
              connected = false;
              message = 'Companies House rejected the API key (HTTP 401). Regenerate it from your Companies House developer account.';
            } else if (res.ok) {
              connected = true;
              message = 'Companies House key is valid (Public Data API reachable).';
            } else {
              connected = false;
              message = `Companies House check failed (HTTP ${res.status}).`;
            }
          } catch {
            connected = false;
            message = 'Companies House check could not complete (network error or timeout).';
          }
          break;
        }
        case 'hunter': {
          connected = looksLikeApiKey(resolved.apiKey);
          message = connected
            ? 'Hunter key format looks valid. Live validation happens on the first domain search (which spends Hunter credits) — no credits were spent by this test.'
            : 'Hunter key format looks invalid (expected a non-empty token without whitespace).';
          break;
        }
        case 'millionverifier': {
          connected = looksLikeApiKey(resolved.apiKey);
          message = connected
            ? 'MillionVerifier key format looks valid. Live validation happens on the first real verification (1 credit) — no credits were spent by this test.'
            : 'MillionVerifier key format looks invalid (expected a non-empty token without whitespace).';
          break;
        }
        default:
          return NextResponse.json({ error: 'Unsupported provider' }, { status: 400 });
      }

      // Persist the test result on the workspace credential row.
      if (resolved.source === 'workspace') {
        await markWorkspaceCredentialValidated({
          orgId: user.orgId,
          provider,
          error: connected ? null : message,
        });
      }

      return NextResponse.json({ connected, source: resolved.source, message });
    } catch (error) {
      console.error('Error testing provider credential:', error);
      return NextResponse.json({ error: 'Failed to test provider credential' }, { status: 500 });
    }
  });
}
