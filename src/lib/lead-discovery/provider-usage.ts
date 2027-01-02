// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — External Provider Usage Accounting (#190/#191/#262)
//
// One ProviderUsageEvent row per billable external provider operation
// (Apollo search page, MillionVerifier credit, Hunter search, …) so
// usage and cost are attributable per user/workspace.
//
// HONESTY & SAFETY RULES
//   - NEVER records credential values — only provider/operation/units.
//   - `requestId` is the caller-supplied idempotency key (provider +
//     operation + run identity). The UNIQUE index makes a retried run
//     double-count-proof: the second insert fails and is swallowed.
//   - Usage recording MUST NEVER break the caller's actual work: every
//     failure here is logged and swallowed.
// ═══════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';
import { createHash } from 'crypto';

export interface RecordProviderUsageParams {
  /** Stable idempotency key — provider + operation + run identity. */
  requestId: string;
  userId?: string | null;
  orgId?: string | null;
  provider: string;
  operation: string;
  units?: number;
  creditCost?: number;
  success?: boolean;
  /** Small JSON-serializable summary (never credentials, never raw bodies). */
  detail?: Record<string, unknown> | null;
}

/**
 * Record one provider usage event, idempotent on requestId.
 * Swallows every error — usage accounting is observability, never a
 * blocker for the operation it measures.
 */
export async function recordProviderUsage(params: RecordProviderUsageParams): Promise<void> {
  try {
    await db.providerUsageEvent.create({
      data: {
        requestId: params.requestId,
        userId: params.userId ?? null,
        orgId: params.orgId ?? null,
        provider: params.provider,
        operation: params.operation,
        units: Math.max(0, Math.floor(params.units ?? 1)),
        creditCost: Math.max(0, Math.floor(params.creditCost ?? 0)),
        success: params.success ?? true,
        detail: params.detail ? JSON.stringify(params.detail).slice(0, 500) : null,
      },
    });
  } catch {
    // Duplicate requestId (idempotent retry) or transient DB failure:
    // usage accounting must never break the measured operation.
  }
}

/** Deterministic requestId helper: provider + operation + stable inputs. */
export function usageRequestId(provider: string, operation: string, ...parts: (string | number)[]): string {
  return createHash('sha256')
    .update([provider, operation, ...parts.map(String)].join('|'))
    .digest('hex')
    .slice(0, 40);
}

export interface ProviderUsageSummary {
  provider: string;
  operation: string;
  totalUnits: number;
  totalCredits: number;
  eventCount: number;
}

/** Aggregate usage for a user (and optionally their workspace). */
export async function summarizeProviderUsage(
  userId: string,
  orgId?: string | null
): Promise<ProviderUsageSummary[]> {
  const grouped = await db.providerUsageEvent.groupBy({
    by: ['provider', 'operation'],
    where: orgId ? { OR: [{ userId }, { orgId }] } : { userId },
    _sum: { units: true, creditCost: true },
    _count: { _all: true },
  });
  return grouped.map((g) => ({
    provider: g.provider,
    operation: g.operation,
    totalUnits: g._sum.units ?? 0,
    totalCredits: g._sum.creditCost ?? 0,
    eventCount: g._count._all,
  }));
}
