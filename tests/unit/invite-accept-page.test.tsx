// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: Invitation Accept Page (magic link)
//
// Covers the /invite/accept frontend added with the W1-D invitation
// lifecycle completion:
//   - missing token → clear guidance (no token in the URL)
//   - expired / already-accepted invitation → honest messaging
//   - signed-out invitee → org/role/email details + sign-in CTA
//     (deep-link ?auth=signin), no premature accept call
//   - signed-in invitee → Accept hits POST and shows the joined panel
//   - email mismatch (403) → explains WHICH address may accept
// ═══════════════════════════════════════════════════════════════════

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

const SEARCH_TOKEN = 'tok-abcdef123456';

vi.mock('next/navigation', () => ({
  useSearchParams: vi.fn(() => new URLSearchParams(`token=${SEARCH_TOKEN}`)),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn(), back: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/invite/accept',
}));

vi.mock('next/link', () => ({
  default: ({ children, href, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => (
    <a href={href} {...props}>{children}</a>
  ),
}));

vi.mock('@/components/brand/brand-logo', () => ({
  BrandLogo: () => <div data-testid="brand-logo" />,
}));

import InviteAcceptPage from '@/app/invite/accept/page';
import { useSearchParams } from 'next/navigation';

interface Route {
  match: (url: string, method: string) => boolean;
  status: number;
  body: unknown;
}

function stubFetch(routes: Route[]) {
  const fetchMock = vi.fn(async (input: unknown, init?: { method?: string }) => {
    const url = typeof input === 'string' ? input : String((input as { url?: string }).url ?? '');
    const method = (init?.method ?? 'GET').toUpperCase();
    for (const route of routes) {
      if (route.match(url, method)) {
        return {
          ok: route.status >= 200 && route.status < 300,
          status: route.status,
          json: async () => route.body,
        };
      }
    }
    throw new Error(`unstubbed fetch: ${method} ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const actEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};
actEnvironment.IS_REACT_ACT_ENVIRONMENT = true;

const VALID_INVITATION = {
  invitation: {
    id: 'inv-1',
    email: 'new.member@example.com',
    role: 'member',
    expiresAt: new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString(),
    createdAt: new Date().toISOString(),
    organization: { id: 'org-1', name: 'Acme Agency', logo: null },
    inviter: { name: 'Priya Owner', email: 'priya@acme.example' },
  },
};

async function renderPage(): Promise<{ container: HTMLDivElement; root: Root }> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(<InviteAcceptPage />);
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 15));
  });
  return { container, root };
}

describe('InviteAcceptPage (/invite/accept)', () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;

  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    root = null;
    container?.remove();
    container = null;
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('shows clear guidance when the token is missing from the link', async () => {
    // Override the token-bearing search params for this case only.
    vi.mocked(useSearchParams).mockReturnValue(new URLSearchParams('') as never);
    try {
      const rendered = await renderPage();
      expect(rendered.container.textContent).toContain('Invitation link incomplete');
    } finally {
      vi.mocked(useSearchParams).mockReturnValue(new URLSearchParams(`token=${SEARCH_TOKEN}`) as never);
    }
  });

  it('shows invitation details and a sign-in CTA for a signed-out invitee (no accept call)', async () => {
    const fetchMock = stubFetch([
      {
        match: (url, method) => method === 'GET' && url.includes(`/api/team/invite/${SEARCH_TOKEN}`),
        status: 200,
        body: VALID_INVITATION,
      },
      { match: (url, method) => method === 'GET' && url.includes('/api/auth/me'), status: 401, body: { error: 'Not authenticated' } },
    ]);
    const rendered = await renderPage();
    const text = rendered.container.textContent ?? '';
    expect(text).toContain('Join Acme Agency on AcquisitionOS');
    expect(text).toContain('Priya Owner invited you');
    expect(text).toContain('new.member@example.com');
    expect(text).toContain('Invited as Member');
    const signIn = rendered.container.querySelector('[data-testid="signin-link"]');
    expect(signIn?.getAttribute('href')).toBe('/?auth=signin');
    // No POST may happen before the invitee is signed in.
    expect(fetchMock.mock.calls.every(([, init]) => (init?.method ?? 'GET').toUpperCase() !== 'POST')).toBe(true);
  });

  it('accepts the invitation for a signed-in invitee and shows the joined panel', async () => {
    const fetchMock = stubFetch([
      {
        match: (url, method) => method === 'GET' && url.includes(`/api/team/invite/${SEARCH_TOKEN}`),
        status: 200,
        body: VALID_INVITATION,
      },
      {
        match: (url, method) => method === 'GET' && url.includes('/api/auth/me'),
        status: 200,
        body: { user: { id: 'u-1', email: 'new.member@example.com' } },
      },
      {
        match: (url, method) => method === 'POST' && url.includes(`/api/team/invite/${SEARCH_TOKEN}`),
        status: 200,
        body: { message: 'Invitation accepted successfully', orgId: 'org-1', role: 'member' },
      },
    ]);
    const rendered = await renderPage();
    const acceptButton = Array.from(rendered.container.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('Accept invitation')
    );
    expect(acceptButton).toBeTruthy();

    await act(async () => {
      acceptButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 15));
    });

    const post = fetchMock.mock.calls.find(([, init]) => (init?.method ?? '').toUpperCase() === 'POST');
    expect(post?.[0]).toContain(encodeURIComponent(SEARCH_TOKEN));
    expect(rendered.container.textContent).toContain("You're in!");
    expect(rendered.container.textContent).toContain('You have joined Acme Agency as Member');
  });

  it('explains the email-mismatch case (403) without hiding the invited address', async () => {
    stubFetch([
      {
        match: (url, method) => method === 'GET' && url.includes(`/api/team/invite/${SEARCH_TOKEN}`),
        status: 200,
        body: VALID_INVITATION,
      },
      {
        match: (url, method) => method === 'GET' && url.includes('/api/auth/me'),
        status: 200,
        body: { user: { id: 'u-2', email: 'someone.else@example.com' } },
      },
      {
        match: (url, method) => method === 'POST' && url.includes(`/api/team/invite/${SEARCH_TOKEN}`),
        status: 403,
        body: { error: 'This invitation was issued to a different email address' },
      },
    ]);
    const rendered = await renderPage();
    const acceptButton = Array.from(rendered.container.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('Accept invitation')
    );
    expect(acceptButton).toBeTruthy();
    await act(async () => {
      acceptButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
    const text = rendered.container.textContent ?? '';
    expect(text).toContain('Invitation not accepted');
    expect(text).toContain('new.member@example.com');
  });

  it('honest messaging for an expired invitation (410)', async () => {
    stubFetch([
      {
        match: (url) => url.includes(`/api/team/invite/${SEARCH_TOKEN}`),
        status: 410,
        body: { error: 'Invitation has expired', expired: true },
      },
    ]);
    const rendered = await renderPage();
    const text = rendered.container.textContent ?? '';
    expect(text).toContain('This invitation is no longer available');
    expect(text).toContain('expired');
    expect(text).toContain('Ask the workspace owner to send a new one');
  });
});
