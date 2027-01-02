// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Component Test: Autopilot estimate panel (NEW-10, #253)
// ═══════════════════════════════════════════════════════════════════
// Asserts the no-surprise billing flow: clicking "Run now" opens the
// pre-approval estimate panel (fetched from /api/credits/
// autopilot-estimate) BEFORE any run is started — the run endpoint is
// not called until the user explicitly approves with "Start run now".
// House convention: createRoot + act + stubbed global fetch
// (see ai-providers-panel.test.tsx).
// ═══════════════════════════════════════════════════════════════════

import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import AutopilotTab from '@/components/dashboard/autopilot-tab';

const NO_AUTO_CHARGE_STATEMENT = 'Plan changes do not automatically charge or refund credits.';

const ACTIVE_AUTOPILOT = {
  id: 'ap1',
  name: 'Dental daily',
  status: 'ACTIVE',
  niches: ['Dental', 'Hospital'],
  geography: { city: 'Mumbai' },
  workflowId: 'wf1',
  workflow: { id: 'wf1', name: 'Test WF', status: 'active' },
  workflowEligible: true,
  schedule: 'daily',
  lastRunAt: null,
  nextRunAt: null,
  lastError: null,
  runCount: 0,
  totalDiscovered: 0,
  totalSaved: 0,
  totalProcessed: 0,
  totalExecutions: 0,
  createdAt: '2026-12-01T00:00:00.000Z',
};

const ESTIMATE = {
  ok: true,
  config: {
    source: 'saved',
    autopilotId: 'ap1',
    autopilotName: 'Dental daily',
    niches: ['Dental', 'Hospital'],
    countries: [],
    worldwide: true,
    countryJobGroups: 1,
    discoveryJobs: 2,
    discoveryBatchPerJob: 20,
    linkedWorkflow: { id: 'wf1', name: 'Test WF', status: 'active', eligible: true, note: '' },
  },
  lineItems: [
    {
      key: 'lead_discovery',
      label: 'Lead discovery',
      min: 0,
      expected: 40,
      max: 40,
      formula: '2 niches × 1 country group = 2 jobs × 20 leads × 1 credit per lead',
      note: 'Charged per lead actually imported.',
    },
    {
      key: 'workflow_execution',
      label: 'Workflow execution fee (flat)',
      min: 0,
      expected: 5,
      max: 5,
      formula: '5 credits × 1 parent execution (max 1 per run)',
      note: 'Charged once when the run\'s ONE parent workflow execution is created.',
    },
  ],
  discoveryCredits: { perLeadCost: 1, maxLeads: 40, preflightRequired: 40, min: 0, expected: 40, max: 40, source: 's' },
  executionFees: {
    feePerExecution: 5,
    executions: { min: 0, expected: 1, max: 1 },
    min: 0,
    expected: 5,
    max: 5,
    source: 's',
  },
  totalEstimate: { min: 0, expected: 45, max: 45 },
  currentBalance: { total: 120, monthly: 100, rollover: 10, addons: 10, plan: 'pro', source: 's' },
  sufficient: true,
  requiredForRunnerPreflight: 40,
  shortfall: null,
  possibleWorkflowActionCosts: [
    { action: 'ai_analysis', credits: 0.15 },
    { action: 'send_email', credits: 0.1 },
    { action: 'wait_delay', credits: 0 },
  ],
  aiProviderSpend: {
    notAvailable: true,
    reason: 'Provider-side AI spend for a run is not knowable before the run executes — no amount is shown and none is estimated.',
    source: 's',
  },
  estimateNote: `This is a pre-run approximation computed from the published cost tables. There are no automatic top-ups and no hidden charges. ${NO_AUTO_CHARGE_STATEMENT}`,
  noAutoChargeStatement: NO_AUTO_CHARGE_STATEMENT,
  sources: [],
};

const actEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};
actEnvironment.IS_REACT_ACT_ENVIRONMENT = true;

async function flushReact(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function findButton(container: HTMLElement | ParentNode, text: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll('button')).find(
    (button) => button.textContent?.includes(text)
  );
}

describe('AutopilotTab estimate panel', () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;
  let requests: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];

  afterEach(async () => {
    if (root) {
      await act(async () => root?.unmount());
    }
    root = null;
    container?.remove();
    container = null;
    vi.unstubAllGlobals();
  });

  it('shows the estimate before approval; the run starts only on explicit confirmation', async () => {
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

      if (url === '/api/autopilot') {
        return json({
          autopilots: [ACTIVE_AUTOPILOT],
          plan: 'pro',
          entitlement: { limit: 3, used: 1, allowed: true, overLimit: false },
        });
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
        return json({ worldwide: { value: 'Worldwide', label: 'Worldwide' }, countries: [], total: 0, maxSelection: 30 });
      }
      if (url === '/api/credits/autopilot-estimate?autopilotId=ap1') {
        return json(ESTIMATE);
      }
      if (url === '/api/autopilot/ap1/run' && method === 'POST') {
        return json({
          runId: 'run-1',
          status: 'COMPLETED',
          discovered: 2,
          saved: 2,
          processed: 2,
          executionsCreated: 1,
        });
      }
      return json({ error: `Unexpected test request: ${method} ${url}` }, 404);
    });

    vi.stubGlobal('fetch', fetchMock);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(createElement(AutopilotTab));
      await flushReact();
    });

    // The ACTIVE autopilot renders with its "Run now" button.
    expect(container.textContent).toContain('Dental daily');
    const runNowButton = findButton(container, 'Run now');
    expect(runNowButton).toBeTruthy();

    // ── Clicking "Run now" OPENS the estimate panel, not the run. ──
    await act(async () => {
      runNowButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await flushReact();
    });

    // The estimate was fetched for THIS configuration…
    expect(requests.some((r) => r.url === '/api/credits/autopilot-estimate?autopilotId=ap1')).toBe(true);
    // …and NO run has been started yet (nothing POSTed to the run endpoint).
    expect(requests.some((r) => r.method === 'POST' && r.url === '/api/autopilot/ap1/run')).toBe(false);

    // The panel (Radix dialog portal → document.body) is visible BEFORE
    // the approval click, with the estimate + honesty statements.
    const panelText = document.body.textContent || '';
    expect(panelText).toContain('Estimated credits');
    expect(panelText).toContain('0–45'); // total estimate min–max
    expect(panelText).toContain('expected 45');
    expect(panelText).toContain('Current balance');
    expect(panelText).toContain('120'); // balance
    expect(panelText).toContain('Credits sufficient');
    expect(panelText).toContain('Lead discovery');
    expect(panelText).toContain('Workflow execution fee (flat)');
    expect(panelText).toContain('2 niches × 1 country group = 2 jobs × 20 leads × 1 credit per lead');
    expect(panelText).toContain('charged only when executed');
    expect(panelText).toContain(NO_AUTO_CHARGE_STATEMENT); // verbatim
    expect(panelText).toContain('no automatic top-ups');
    // Provider spend is honestly notAvailable — never estimated.
    expect(panelText).toContain('not knowable before the run executes');
    // The panel is an aria-live region.
    expect(document.body.querySelector('[aria-live="polite"]')).toBeTruthy();

    // ── The run starts ONLY after the explicit approval click. ──
    const startButton = findButton(document.body, 'Start run now');
    expect(startButton).toBeTruthy();
    await act(async () => {
      startButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await flushReact();
    });

    expect(requests.some((r) => r.method === 'POST' && r.url === '/api/autopilot/ap1/run')).toBe(true);
  });

  it('an estimate API failure shows the honest error and still allows starting the run', async () => {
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

      if (url === '/api/autopilot') {
        return json({
          autopilots: [ACTIVE_AUTOPILOT],
          plan: 'pro',
          entitlement: { limit: 3, used: 1, allowed: true, overLimit: false },
        });
      }
      if (url === '/api/autopilot/workflows') return json({ workflows: [] });
      if (url === '/api/autopilot/niches') return json({ niches: [] });
      if (url === '/api/business-profiles') return json({ profiles: [] });
      if (url === '/api/autopilot/countries') {
        return json({ worldwide: { value: 'Worldwide', label: 'Worldwide' }, countries: [], total: 0, maxSelection: 30 });
      }
      if (url.startsWith('/api/credits/autopilot-estimate')) {
        return json({ error: 'Estimate service offline' }, 500);
      }
      if (url === '/api/autopilot/ap1/run' && method === 'POST') {
        return json({ runId: 'run-2', status: 'COMPLETED', discovered: 0, saved: 0, processed: 0, executionsCreated: 0 });
      }
      return json({ error: `Unexpected test request: ${method} ${url}` }, 404);
    });

    vi.stubGlobal('fetch', fetchMock);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(createElement(AutopilotTab));
      await flushReact();
    });

    const runNowButton = findButton(container, 'Run now');
    expect(runNowButton).toBeTruthy();
    await act(async () => {
      runNowButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await flushReact();
    });

    // Honest error surfaced — nothing silently hidden.
    const panelText = document.body.textContent || '';
    expect(panelText).toContain('Estimate unavailable');
    expect(panelText).toContain('Estimate service offline');
    expect(panelText).toContain('You can still start the run');

    // …and NOTHING is disabled: the approval click still starts the run
    // (the runner's own server-side pre-flight remains authoritative).
    const startButton = findButton(document.body, 'Start run now');
    expect(startButton).toBeTruthy();
    expect(startButton?.disabled).toBe(false);
    await act(async () => {
      startButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await flushReact();
    });
    expect(requests.some((r) => r.method === 'POST' && r.url === '/api/autopilot/ap1/run')).toBe(true);
  });
});
