// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Webhook Event Emitters (NEW-07)
//
// Thin never-throw wrappers around publishEvent for the canonical
// business events. Call sites import these LAZILY via dynamic import()
// so the emitters (and the webhook service) are never on the critical
// module graph — a webhook problem can never break a lead/deal write.
//
// publishEvent itself never throws (log-and-continue); these wrappers
// add a second safety net so ANY failure resolves silently.
// ═══════════════════════════════════════════════════════════════════

import type { WebhookEventType } from '@/lib/webhooks/outbound-webhook-service';

async function emitNeverThrow(
  eventType: WebhookEventType,
  payload: Record<string, unknown>,
  tenant: { userId?: string | null; orgId?: string | null }
): Promise<void> {
  try {
    const { publishEvent } = await import('@/lib/webhooks/outbound-webhook-service');
    await publishEvent({
      userId: tenant.userId ?? '',
      orgId: tenant.orgId ?? null,
      eventType,
      payload,
    });
  } catch (error) {
    // Never throw — event emission must not break the host operation.
    console.error(`[webhooks] emit ${eventType} failed (suppressed):`, error);
  }
}

/** lead.created — payload: { id, businessName, stage, source, city?, country?, niche?, createdAt } */
export async function emitLeadCreated(params: {
  userId?: string | null;
  orgId?: string | null;
  lead: {
    id: string;
    businessName: string;
    stage?: string;
    source?: string | null;
    city?: string | null;
    country?: string | null;
    niche?: string | null;
    createdAt?: Date | string;
  };
}): Promise<void> {
  return emitNeverThrow(
    'lead.created',
    {
      id: params.lead.id,
      businessName: params.lead.businessName,
      stage: params.lead.stage ?? 'discovered',
      source: params.lead.source ?? null,
      city: params.lead.city ?? null,
      country: params.lead.country ?? null,
      niche: params.lead.niche ?? null,
      createdAt: (params.lead.createdAt ?? new Date()).toString(),
    },
    params
  );
}

/** lead.stage_changed — payload: { id, fromStage, toStage, changedAt } */
export async function emitLeadStageChanged(params: {
  userId?: string | null;
  orgId?: string | null;
  leadId: string;
  fromStage: string;
  toStage: string;
}): Promise<void> {
  return emitNeverThrow(
    'lead.stage_changed',
    {
      id: params.leadId,
      fromStage: params.fromStage,
      toStage: params.toStage,
      changedAt: new Date().toISOString(),
    },
    params
  );
}

/** deal.won — payload: { id, leadId?, title?, finalPrice?, currency?, status, changedAt } */
export async function emitDealWon(params: {
  userId?: string | null;
  orgId?: string | null;
  deal: {
    id: string;
    leadId?: string | null;
    title?: string | null;
    finalPrice?: number | null;
    currency?: string | null;
    status?: string;
  };
  leadId?: string;
}): Promise<void> {
  return emitNeverThrow(
    'deal.won',
    {
      id: params.deal.id,
      leadId: params.leadId ?? params.deal.leadId ?? null,
      title: params.deal.title ?? null,
      finalPrice: params.deal.finalPrice ?? null,
      currency: params.deal.currency ?? 'USD',
      status: params.deal.status ?? 'accepted',
      changedAt: new Date().toISOString(),
    },
    params
  );
}

/** deal.lost — payload: { id, leadId?, title?, finalPrice?, currency?, status, changedAt } */
export async function emitDealLost(params: {
  userId?: string | null;
  orgId?: string | null;
  deal: {
    id: string;
    leadId?: string | null;
    title?: string | null;
    finalPrice?: number | null;
    currency?: string | null;
    status?: string;
  };
  leadId?: string;
}): Promise<void> {
  return emitNeverThrow(
    'deal.lost',
    {
      id: params.deal.id,
      leadId: params.leadId ?? params.deal.leadId ?? null,
      title: params.deal.title ?? null,
      finalPrice: params.deal.finalPrice ?? null,
      currency: params.deal.currency ?? 'USD',
      status: params.deal.status ?? 'rejected',
      changedAt: new Date().toISOString(),
    },
    params
  );
}
