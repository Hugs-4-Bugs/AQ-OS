// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Focused test: Autopilot CREATE dialog shows the
// pre-config consumption estimate BEFORE the create/schedule
// commitment (#253 create-flow closure)
// ═══════════════════════════════════════════════════════════════════
// The "Run now" flow already showed the estimate before approval; the
// CREATE/SCHEDULE flow only said "scheduling itself costs 0 credits"
// — the actual per-run consumption of the configured niches/geography
// was never shown before the user committed. This test pins the
// gap-fill: the create dialog fetches the PRE-CONFIG preview
// (POST /api/credits/autopilot-estimate { niches, geography }) and
// renders the server-computed estimate (line items, sufficiency, the
// no-auto-charge statement) before "Create Autopilot" is clicked.
// House convention: createRoot + act + stubbed global fetch.
// ═══════════════════════════════════════════════════════════════════

import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import AutopilotTab from '@/components/dashboard/autopilot-tab';

const NO_AUTO_CHARGE_STATEMENT =
  'Plan changes do not automatically charge or refund credits.';

const ESTIMATE = {
  ok: true,
  config: {
    niches: ['Dental'],
    countries: [],
    worldwide: true,
    discoveryJobs: 1,
  },
  lineItems: [
    {
      key: 'lead_discovery',
      label: 'Lead discovery',
      min: 0,
      expected: 20,
      max: 20,
      formula: '1 niche × 1 country group = 1 job × 20 leads × 1 credit per lead',
      note: 'Charged per lead actually imported.',
    },
  ],
  totalEstimate: { min: 20, expected: 20, max: 20 },
  currentBalance: { total: 120, plan: 'pro' },
  sufficient: true,
  shortfall: null,
  requiredForRunnerPreflight: 20,
  possibleWorkflowActionCosts: [],
  aiProviderSpend: { notAvailable: true, reason: 'Providers do not report spend.' },
  estimateNote: 'Estimate only — the runner\u2019s pre-flight check is authoritative.',
  noAutoChargeStatement: NO_AUTO_CHARGE_STATEMENT,
};

const actEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};
actEnvironment.IS_REACT_ACT_ENVIRONMENT = true;

const flushReact = async (): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, 0));
};

function findButton(scope: ParentNode, text: string): HTMLButtonElement | undefined {
  return Array.from(scope.querySelectorAll('button')).find((b) =>
    (b.textContent ?? '').includes(text)
  );
}

describe('AutopilotTab create dialog — pre-config estimate', () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;
  let requests: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];

  const installFetch = (estimateResponse?: () => Response) => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method || 'GET';
      let body: Record<string, unknown> | undefined;
      if (typeof init?.body === 'string') {
        body = JSON.parse(init.body) as Record<string, unknown>;
      }
      requests.push({ url, method, body });

      const json = (payload: unknown, status = 200) =>
        new Response(JSON.stringify(payload), {
          status,
          headers: { 'content-type': 'application/json' },
        });

      if (url === '/api/autopilot' && method === 'GET') {
        return json({
          autopilots: [],
          plan: 'pro',
          entitlement: { limit: 3, used: 0, allowed: true, overLimit: false },
        });
      }
      if (url === '/api/autopilot' && method === 'POST') {
        return json({ id: 'ap-new', name: 'Dental daily', status: 'ACTIVE' }, 201);
      }
      if (url === '/api/autopilot/workflows') {
        return json({
          workflows: [
            { id: 'wf1', name: 'Test WF', description: null, status: 'active', stepCount: 3 },
          ],
        });
      }
      if (url === '/api/autopilot/niches') return json({ niches: [] });
      if (url === '/api/business-profiles') return json({ profiles: [] });
      if (url === '/api/autopilot/countries') {
        return json({
          worldwide: { value: 'Worldwide', label: 'Worldwide' },
          countries: [],
          total: 0,
          maxSelection: 30,
        });
      }
      if (url === '/api/credits/autopilot-estimate' && method === 'POST') {
        return estimateResponse ? estimateResponse() : json(ESTIMATE);
      }
      return json({ error: `Unexpected test request: ${method} ${url}` }, 404);
    });
    vi.stubGlobal('fetch', fetchMock);
  };

  afterEach(async () => {
    if (root) {
      await act(async () => root?.unmount());
    }
    root = null;
    container?.remove();
    container = null;
    vi.unstubAllGlobals();
    requests = [];
  });

  it('shows the pre-config per-run estimate inside the create dialog BEFORE creation', async () => {
    installFetch();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(createElement(AutopilotTab));
      await flushReact();
    });

    // Open the create dialog.
    const newButton = findButton(container ?? document.body, 'New Autopilot');
    expect(newButton).toBeTruthy();
    await act(async () => {
      newButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await flushReact();
    });

    // The dialog is portaled into document.body.
    const dialogScope: ParentNode = document.body;

    // Select the "Dental" niche toggle.
    const dentalToggle = findButton(dialogScope, 'Dental');
    expect(dentalToggle).toBeTruthy();
    await act(async () => {
      dentalToggle?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await flushReact();
    });

    // Ask for the estimate.
    const estimateButton = Array.from(dialogScope.querySelectorAll('button')).find(
      (b) => b.getAttribute('aria-label') === "Estimate this configuration's credit consumption"
    );
    expect(estimateButton).toBeTruthy();
    await act(async () => {
      estimateButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await flushReact();
    });

    // The PRE-CONFIG preview was requested with the configured niches
    // and the default worldwide geography (no countries key).
    const preConfig = requests.find(
      (r) => r.url === '/api/credits/autopilot-estimate' && r.method === 'POST'
    );
    expect(preConfig).toBeDefined();
    expect(preConfig?.body).toEqual({ niches: ['Dental'], geography: {} });

    // The server-computed estimate is rendered BEFORE any create call.
    const text = document.body.textContent || '';
    expect(text).toContain('Estimated credits per run');
    expect(text).toContain('20');
    expect(text).toContain('Lead discovery');
    expect(text).toContain('1 niche × 1 country group = 1 job × 20 leads × 1 credit per lead');
    expect(text).toContain(NO_AUTO_CHARGE_STATEMENT);
    // Nothing was created yet.
    expect(requests.some((r) => r.url === '/api/autopilot' && r.method === 'POST')).toBe(false);
  });

  it('an estimate failure shows the honest error and never blocks creation', async () => {
    installFetch(() =>
      new Response(JSON.stringify({ error: 'No credit cost table is configured.' }), {
        status: 503,
        headers: { 'content-type': 'application/json' },
      })
    );
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(createElement(AutopilotTab));
      await flushReact();
    });

    await act(async () => {
      findButton(container ?? document.body, 'New Autopilot')?.dispatchEvent(
        new MouseEvent('click', { bubbles: true })
      );
      await flushReact();
    });
    await act(async () => {
      findButton(document.body, 'Dental')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await flushReact();
    });
    const estimateButton = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.getAttribute('aria-label') === "Estimate this configuration's credit consumption"
    );
    await act(async () => {
      estimateButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await flushReact();
    });

    const text = document.body.textContent || '';
    expect(text).toContain('No credit cost table is configured.');

    // The estimate failure NEVER blocks creation: the create button is
    // still present and enabled (the runner's pre-flight stays
    // authoritative at run time — the dialog does not lock the flow).
    const createButton = findButton(document.body, 'Create Autopilot');
    expect(createButton).toBeTruthy();
    expect(createButton?.disabled).toBe(false);
    // No create was attempted in this interaction, and none is needed:
    // the assertion above is the no-surprise contract (honest error +
    // flow not blocked).
  });
});
