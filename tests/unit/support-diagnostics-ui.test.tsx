// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Focused test: support ticket form exposes the
// redacted diagnostics preview + explicit opt-in attach (#250)
// ═══════════════════════════════════════════════════════════════════
// The diagnostics API (GET/POST /api/support/diagnostics) was fully
// built and tested but unreachable from the app — no component ever
// called it. This test pins the #250 closure gap-fill: the shared
// ticket form now lets the user (1) PREVIEW the exact redacted bundle
// and the redaction policy before any decision, (2) explicitly opt in
// to attaching it, and (3) the attach only happens after the ticket is
// created — nothing is attached without the opt-in.
// House convention: createRoot + act + stubbed global fetch.
// ═══════════════════════════════════════════════════════════════════

import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import SupportTicketForm from '@/components/support/support-ticket-form';

const BUNDLE = {
  schema: 'support.diagnostics/1',
  generatedAt: '2027-01-02T00:00:00.000Z',
  workspace: { organizationName: 'Acme', counts: { leads: 12, deals: 3 } },
  featureAvailability: { warmup: { available: false, blocker: 'ACTIVATION_BLOCKER' } },
};

const POLICY =
  'This diagnostics bundle contains only: ids, the organization name, role/plan enums, feature-availability flags, bounded row counts, error counts and timestamps.';

const actEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};
actEnvironment.IS_REACT_ACT_ENVIRONMENT = true;

describe('SupportTicketForm — #250 redacted diagnostics UI', () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;
  let fetchCalls: Array<{ url: string; init?: RequestInit }> = [];

  const flushReact = async (): Promise<void> => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  };

  const renderForm = (props: Record<string, unknown> = {}) => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root?.render(createElement(SupportTicketForm, { category: 'billing', ...props }));
    });
  };

  const findButton = (label: string): HTMLButtonElement | null =>
    Array.from(container?.querySelectorAll('button') ?? []).find(
      (b) => (b.textContent ?? '').includes(label) || b.getAttribute('aria-label') === label
    ) as HTMLButtonElement | null;

  const setNativeValue = (
    el: HTMLInputElement | HTMLTextAreaElement,
    value: string
  ): void => {
    const proto =
      el instanceof HTMLTextAreaElement
        ? window.HTMLTextAreaElement.prototype
        : window.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    setter?.call(el, value);
  };

  const fillRequiredFields = () => {
    const subject = container?.querySelector('#st-subject') as HTMLInputElement | null;
    const description = container?.querySelector('#st-description') as HTMLTextAreaElement | null;
    act(() => {
      if (subject) {
        setNativeValue(subject, 'Autopilot run failed');
        subject.dispatchEvent(new Event('input', { bubbles: true }));
      }
      if (description) {
        setNativeValue(
          description,
          'The nightly autopilot run stopped after discovery with a credit error.'
        );
        description.dispatchEvent(new Event('input', { bubbles: true }));
      }
    });
  };

  afterEach(async () => {
    if (root) {
      await act(async () => root?.unmount());
    }
    root = null;
    container?.remove();
    container = null;
    vi.unstubAllGlobals();
    fetchCalls = [];
  });

  it('previews the redacted bundle and policy BEFORE any attach decision (privacy control)', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      fetchCalls.push({ url: String(input), init });
      return new Response(JSON.stringify({ bundle: BUNDLE, redactionPolicy: POLICY }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    renderForm();
    const previewBtn = findButton('Preview the redacted diagnostics bundle');
    expect(previewBtn).not.toBeNull();

    await act(async () => {
      previewBtn?.click();
    });
    // Exactly one GET, nothing else
    expect(fetchCalls.map((c) => c.url)).toEqual(['/api/support/diagnostics']);
    const pre = container?.querySelector('pre');
    expect(pre).not.toBeNull();
    expect(pre?.textContent).toContain('"leads": 12');
    const text = container?.textContent ?? '';
    expect(text).toContain(POLICY.slice(0, 60));
    // The opt-in checkbox is present and UNCHECKED by default
    const checkbox = container?.querySelector(
      'input[type="checkbox"][aria-label*="diagnostics"]'
    ) as HTMLInputElement | null;
    expect(checkbox).not.toBeNull();
    expect(checkbox?.checked).toBe(false);
  });

  it('attaches ONLY after the explicit opt-in, and only to the created ticket', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      fetchCalls.push({ url, init });
      if (url === '/api/support/diagnostics') {
        const method = init?.method ?? 'GET';
        if (method === 'GET') {
          return new Response(JSON.stringify({ bundle: BUNDLE, redactionPolicy: POLICY }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify({ attached: true, messageId: 'm1', ticketNumber: 'AQ-1001', bundle: BUNDLE }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      // Ticket creation
      return new Response(
        JSON.stringify({
          ticket: { id: 'ticket-42', ticketNumber: 'AQ-1001', subject: 'Autopilot run failed' },
        }),
        { status: 201, headers: { 'content-type': 'application/json' } }
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    renderForm();
    // 1. Load the preview
    await act(async () => {
      findButton('Preview the redacted diagnostics bundle')?.click();
    });
    // 2. Explicit opt-in
    const checkbox = container?.querySelector(
      'input[type="checkbox"][aria-label*="diagnostics"]'
    ) as HTMLInputElement | null;
    act(() => {
      checkbox?.click();
    });
    expect(checkbox?.checked).toBe(true);
    // 3. Fill + submit
    fillRequiredFields();
    await act(async () => {
      findButton('Submit request')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await flushReact();
      await flushReact();
    });

    const post = fetchCalls.find(
      (c) => c.url === '/api/support/diagnostics' && (c.init?.method ?? '') === 'POST'
    );
    expect(post).toBeDefined();
    expect(JSON.parse(String(post?.init?.body))).toEqual({ ticketId: 'ticket-42' });
    // Success screen shows the honest attached status
    const text = container?.textContent ?? '';
    expect(text).toContain('AQ-1001');
    expect(text).toContain('The redacted diagnostics bundle was attached to this ticket.');
  });

  it('never attaches when the opt-in is left unchecked', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      fetchCalls.push({ url, init });
      if (url === '/api/support/tickets') {
        return new Response(
          JSON.stringify({
            ticket: { id: 'ticket-43', ticketNumber: 'AQ-1002', subject: 'Autopilot run failed' },
          }),
          { status: 201, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ bundle: BUNDLE, redactionPolicy: POLICY }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    renderForm();
    // Preview but do NOT check the opt-in
    await act(async () => {
      findButton('Preview the redacted diagnostics bundle')?.click();
    });
    fillRequiredFields();
    await act(async () => {
      findButton('Submit request')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await flushReact();
      await flushReact();
    });

    const post = fetchCalls.find(
      (c) => c.url === '/api/support/diagnostics' && (c.init?.method ?? '') === 'POST'
    );
    expect(post).toBeUndefined();
    expect(container?.textContent ?? '').not.toContain(
      'The redacted diagnostics bundle was attached to this ticket.'
    );
  });
});
