// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Focused test: plan-change preview renders the
// data-preservation facts (#253)
// ═══════════════════════════════════════════════════════════════════
// The plan-transition preview API already returned
// creditsImpact.dataPreservation (over-limit autopilots "preserved but
// not fired", profiles kept read-only, workflow auto-pause) — the tab
// never rendered it. This test pins the #253 gap-fill: the downgrade
// data-preservation lines must be VISIBLE in the preview, alongside the
// no-auto-charge statement. House convention: createRoot + act +
// stubbed global fetch (see ai-providers-panel.test.tsx).
// ═══════════════════════════════════════════════════════════════════

import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import BillingTransparencyTab from '@/components/dashboard/billing-transparency-tab';

const NO_AUTO_CHARGE_STATEMENT = 'Plan changes do not automatically charge or refund credits.';

const DATA_PRESERVATION = [
  'Over-limit business profiles are preserved read-only on downgrade (never deleted).',
  'Over-limit autopilots are preserved but not fired on downgrade.',
  'Workflows are auto-paused on a scheduled downgrade to the free plan.',
];

const TRANSITION = {
  ok: true,
  fromPlan: 'pro',
  toPlan: 'free',
  direction: 'downgrade',
  changes: [
    {
      feature: 'autopilot_access',
      label: 'Autopilot',
      fromValue: { included: true, limit: 3 },
      toValue: { included: false, limit: 0 },
      deltaDirection: 'loss',
      detail: 'Autopilot: 3 → not included (loss).',
    },
  ],
  summary: 'Downgrading from pro to free: 0 improvement(s), 1 reduction(s).',
  creditsImpact: {
    statement: NO_AUTO_CHARGE_STATEMENT,
    upgradeSemantics: 'Upgrades require explicit checkout.',
    downgradeSemantics: 'Downgrades are scheduled for the end of the current billing period.',
    dataPreservation: DATA_PRESERVATION,
    sources: [],
  },
  sources: [],
};

const actEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};
actEnvironment.IS_REACT_ACT_ENVIRONMENT = true;

describe('BillingTransparencyTab — #253 downgrade data-preservation visibility', () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;

  afterEach(async () => {
    if (root) {
      await act(async () => root?.unmount());
    }
    root = null;
    container?.remove();
    container = null;
    vi.unstubAllGlobals();
  });

  it('renders the preview\'s data-preservation lines (autopilots preserved but not fired) before any confirm', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      const json = (payload: unknown, status = 200) =>
        new Response(JSON.stringify(payload), {
          status,
          headers: { 'content-type': 'application/json' },
        });

      if (url === '/api/billing/plan-comparison') {
        return json({ plans: [], sources: [], notConfigured: [] });
      }
      if (url === '/api/credits/explain') {
        return json({ actions: [], sources: [] });
      }
      if (url.startsWith('/api/credits/consumption')) {
        return json({
          balance: { total: 10, monthly: 10, rollover: 0, addons: 0, plan: 'pro' },
          history: { entries: [], total: 0, hasMore: false, limit: 10, offset: 0, scopeNote: '' },
        });
      }
      if (url.startsWith('/api/billing/plan-transitions')) {
        return json(TRANSITION);
      }
      if (url === '/api/credits/provider-spend') {
        return json({
          window: { from: '', to: '' },
          productActionCredits: { totalCreditsConsumed: 0, entryCount: 0, source: '', derived: true },
          aiProviderUsage: { events: 0, totalTokens: 0, source: '', derived: true },
          aiProviderCost: { notAvailable: true, reason: 'none recorded', source: '' },
          explanation: '',
        });
      }
      return json({ error: `Unexpected test request: ${url}` }, 404);
    });

    vi.stubGlobal('fetch', fetchMock);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(createElement(BillingTransparencyTab));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const text = container.textContent || '';
    // The #253 headline: over-limit autopilots on downgrade are
    // "preserved but not fired" — visible in the preview, not just API data.
    expect(text).toContain('What happens to your data on downgrade');
    expect(text).toContain('Over-limit autopilots are preserved but not fired on downgrade.');
    expect(text).toContain('preserved read-only on downgrade (never deleted)');
    expect(text).toContain('Workflows are auto-paused on a scheduled downgrade to the free plan.');
    // The no-auto-charge statement remains visible.
    expect(text).toContain(NO_AUTO_CHARGE_STATEMENT);
  });
});
