// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: Get Started (Onboarding) Tab UI (NEW-09)
// ═══════════════════════════════════════════════════════════════════
// House style (see ai-providers-panel.test.tsx): render with
// createRoot + act, stub global fetch, assert on container text.
// Covers: the 12 guide step titles render from the mocked guide API,
// the private-beta copy is present, and the honest loading → error →
// retry states on fetch rejection (never fake success).
// ═══════════════════════════════════════════════════════════════════

import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import OnboardingTab from '@/components/dashboard/onboarding-tab';

const actEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};
actEnvironment.IS_REACT_ACT_ENVIRONMENT = true;

// ── Mock API payloads (mirror the server contracts) ────────────────

const STEP_TITLES = [
  'Connect an account',
  'Discover your first leads',
  'Review the research',
  'Find the gaps',
  'View the opportunity report',
  'Score and prioritize',
  'Personalize outreach',
  'Review the draft outreach',
  'Send the approved outreach',
  'Handle the reply',
  'Schedule a meeting',
  'Track the pipeline',
];

const GUIDE_PAYLOAD = {
  progress: {
    steps: STEP_TITLES.map((title, i) => ({
      id: `step_${i + 1}`,
      title,
      description: `Description for ${title}.`,
      completed: i < 3,
      evidenceHint: `Artifact for ${title} exists.`,
    })),
    completedCount: 3,
    totalSteps: 12,
    completionRate: 0.25,
  },
  plan: 'free',
  planSource: 'db',
  nextStep: {
    stepId: 'step_4',
    title: STEP_TITLES[3],
    actionHint: 'Read the weaknesses the research identified.',
    state: 'available',
    whatToDo: ['Read the weaknesses the research identified.'],
  },
  blockedSteps: [],
  support: {
    supportTicketsUrl: '/api/support/tickets',
    knowledgeBaseUrl: '/api/support/kb',
    feedbackUrl: '/api/onboarding/feedback',
  },
};

const EDUCATION_PAYLOAD = {
  articles: [
    {
      id: 'the-12-stage-acquisition-workflow',
      title: 'The 12-stage acquisition workflow, explained',
      category: 'Getting started',
      summary: 'AcquisitionOS walks a research-led path.',
      topics: ['12-stage-workflow'],
    },
    {
      id: 'channel-limits-and-why',
      title: 'Channel limits and why they exist',
      category: 'Boundaries',
      summary: 'Sending goes through your connected accounts.',
      topics: ['channel-limits'],
    },
  ],
};

const ADOPTION_PAYLOAD = {
  scope: { orgId: null, userId: 'user-1' },
  windowDays: 30,
  onboarding: {
    stepsDone: 3,
    totalSteps: 12,
    completionRate: 0.25,
    note: 'Marked-step completion: 3 of 12 guided steps marked done.',
  },
  activeUsers: {
    count: 2,
    windowDays: 30,
    note: 'Distinct workspace members with at least one adoption event.',
  },
  eventsByType: { education_article_viewed: 2, feedback_submitted: 1 },
  totalEventsLast30d: 3,
};

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

/** Route the mocked fetch by URL, exactly like the tab calls it. */
function makeFetchMock(): ReturnType<typeof vi.fn> {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === '/api/onboarding/guide') return jsonResponse(GUIDE_PAYLOAD);
    if (url === '/api/onboarding/education') return jsonResponse(EDUCATION_PAYLOAD);
    if (url === '/api/onboarding/adoption') return jsonResponse(ADOPTION_PAYLOAD);
    return jsonResponse({ error: 'Unexpected test request' });
  });
}

describe('OnboardingTab (Get Started)', () => {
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

  function renderTab() {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root?.render(createElement(OnboardingTab));
    });
  }

  it('renders the 12 guide step titles, adoption summary and private-beta copy', async () => {
    vi.stubGlobal('fetch', makeFetchMock());
    renderTab();

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // All 12 step titles from the mocked guide response.
    for (const title of STEP_TITLES) {
      expect(container!.textContent).toContain(title);
    }
    // Adoption measurement summary (observed values).
    expect(container!.textContent).toContain('Adoption measurement');
    expect(container!.textContent).toContain('25%');
    expect(container!.textContent).toContain('Active members');
    // Education list rendered from the mocked articles.
    expect(container!.textContent).toContain(
      'The 12-stage acquisition workflow, explained'
    );
    // The honest private-beta boundary copy.
    expect(container!.textContent).toContain('private beta');
    expect(container!.textContent).toContain('no deliverability guarantees are made');
    // Honest note: steps complete when the real artifact exists.
    expect(container!.textContent).toContain(
      'Steps complete when the real artifact exists in the product'
    );
  });

  it('shows loading skeletons, then honest error states with retry on fetch rejection', async () => {
    // Every fetch starts pending; all are released as rejections after
    // mount so the loading state is observed first.
    const rejectors: Array<(reason: Error) => void> = [];
    const pendingFetch = vi.fn(
      () =>
        new Promise<Response>((_resolve, reject) => {
          rejectors.push(reject);
        })
    );
    vi.stubGlobal('fetch', pendingFetch);
    renderTab();

    // All three sections fired and are still loading (skeletons).
    expect(pendingFetch).toHaveBeenCalledTimes(3);
    expect(container!.querySelectorAll('[data-slot="skeleton"]').length).toBeGreaterThan(0);

    await act(async () => {
      for (const reject of rejectors) reject(new Error('network down'));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // Honest error states — no fake success, retry offered.
    const alerts = container!.querySelectorAll('[role="alert"]');
    expect(alerts.length).toBeGreaterThanOrEqual(3);
    const retryButtons = Array.from(container!.querySelectorAll('button')).filter((b) =>
      b.textContent?.includes('Retry')
    );
    expect(retryButtons.length).toBeGreaterThanOrEqual(3);
    // The static honest boundary copy stays visible even in error state.
    expect(container!.textContent).toContain('private beta');
    // The guide steps are NOT rendered as if everything succeeded.
    expect(container!.textContent).not.toContain('Connect an account');
  });
});
