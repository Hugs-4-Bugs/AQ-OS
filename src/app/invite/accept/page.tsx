'use client';

// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Invitation Accept Page (magic-link target)
//
// The target of the "Accept invitation" button in the workspace
// invitation email (src/lib/workspace-invitation-email.ts builds
// /invite/accept?token=…). The email link is opened by the INVITEE,
// who may not be signed in yet, so this page:
//   1. validates the token via the PUBLIC GET
//      /api/team/invite/[token] (the token IS the credential),
//   2. probes the session via /api/auth/me,
//   3. shows org/inviter/role and either a sign-in/signup CTA
//      (deep-linking the SPA's ?auth= state) or an Accept button
//      hitting the authenticated POST /api/team/invite/[token],
//   4. maps every typed invitation error (403 email mismatch, 409
//      duplicate, 410 expired/accepted, 429 seat limit) to a clear,
//      honest message — the API text is shown verbatim when present.
// ═══════════════════════════════════════════════════════════════════

import React, { Suspense, useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { BrandLogo } from '@/components/brand/brand-logo';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Clock,
  Loader2,
  Mail,
  UserPlus,
} from 'lucide-react';

interface InvitationDetails {
  id: string;
  email: string;
  role: string;
  expiresAt: string;
  createdAt: string;
  organization?: { id: string; name: string; logo?: string | null };
  inviter?: { name?: string | null; email?: string | null };
}

type PageState =
  | { kind: 'missing-token' }
  | { kind: 'loading' }
  | { kind: 'load-error'; message: string }
  | { kind: 'invalid'; status: number; expired: boolean; alreadyAccepted: boolean }
  | { kind: 'ready'; invitation: InvitationDetails; authed: boolean; sessionChecked: boolean }
  | { kind: 'accepting'; invitation: InvitationDetails }
  | { kind: 'accepted'; invitation: InvitationDetails }
  | { kind: 'accept-error'; invitation: InvitationDetails; status: number; message: string };

function humanizeRole(role: string): string {
  switch (role) {
    case 'owner':
      return 'Owner';
    case 'admin':
      return 'Admin';
    case 'member':
      return 'Member';
    case 'viewer':
      return 'Viewer';
    default:
      return role;
  }
}

function formatDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

function AcceptInvitationInner() {
  const searchParams = useSearchParams();
  const token = (searchParams.get('token') ?? '').trim();
  const [state, setState] = useState<PageState>(
    token ? { kind: 'loading' } : { kind: 'missing-token' }
  );

  const load = useCallback(async () => {
    if (!token) {
      setState({ kind: 'missing-token' });
      return;
    }
    setState({ kind: 'loading' });
    try {
      const res = await fetch(`/api/team/invite/${encodeURIComponent(token)}`, { method: 'GET' });
      if (res.ok) {
        const data = (await res.json()) as { invitation: InvitationDetails };
        const invitation = data.invitation;
        // Show the details immediately; probe the session in parallel
        // (the invitee may not be signed in yet).
        setState({ kind: 'ready', invitation, authed: false, sessionChecked: false });
        try {
          const me = await fetch('/api/auth/me');
          setState(
            me.ok
              ? { kind: 'ready', invitation, authed: true, sessionChecked: true }
              : { kind: 'ready', invitation, authed: false, sessionChecked: true }
          );
        } catch {
          // Session probe is best-effort — show the sign-in CTA.
          setState({ kind: 'ready', invitation, authed: false, sessionChecked: true });
        }
        return;
      }
      if (res.status === 404 || res.status === 410) {
        const body = (await res.json().catch(() => ({}))) as {
          expired?: boolean;
          alreadyAccepted?: boolean;
        };
        setState({
          kind: 'invalid',
          status: res.status,
          expired: body.expired === true,
          alreadyAccepted: body.alreadyAccepted === true,
        });
        return;
      }
      setState({ kind: 'load-error', message: 'We could not load this invitation. Please try again.' });
    } catch {
      setState({ kind: 'load-error', message: 'Network error — please check your connection and try again.' });
    }
  }, [token]);

  useEffect(() => {
    // Repo convention (see dashboard-charts.tsx): defer the load via a
    // timer so no setState happens synchronously inside the effect, and
    // cancel it on unmount/token change.
    const timer = setTimeout(() => {
      void load();
    }, 0);
    return () => clearTimeout(timer);
  }, [load]);

  async function accept(invitation: InvitationDetails) {
    setState({ kind: 'accepting', invitation });
    try {
      const res = await fetch(`/api/team/invite/${encodeURIComponent(token)}`, { method: 'POST' });
      if (res.ok) {
        setState({ kind: 'accepted', invitation });
        return;
      }
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      setState({
        kind: 'accept-error',
        invitation,
        status: res.status,
        message: body.error || 'Failed to accept invitation. Please try again.',
      });
    } catch {
      setState({
        kind: 'accept-error',
        invitation,
        status: 0,
        message: 'Network error — please try again.',
      });
    }
  }

  const invitation =
    state.kind === 'ready' || state.kind === 'accepting' ||
    state.kind === 'accepted' || state.kind === 'accept-error'
      ? state.invitation
      : null;
  const organizationName = invitation?.organization?.name ?? 'a workspace';

  return (
    <main className="min-h-screen flex flex-col items-center justify-center bg-background px-4 py-10">
      <Card className="w-full max-w-md" role="status" aria-live="polite">
        <CardHeader className="space-y-1 text-center">
          <div className="flex justify-center pb-1">
            <BrandLogo />
          </div>
          {state.kind === 'missing-token' && (
            <>
              <CardTitle className="text-2xl">Invitation link incomplete</CardTitle>
              <CardDescription>
                This page needs an invitation token. Open the &quot;Accept invitation&quot; button in your invitation email.
              </CardDescription>
            </>
          )}
          {state.kind === 'loading' && (
            <>
              <CardTitle className="text-2xl">Loading your invitation…</CardTitle>
              <CardDescription>Validating your invitation link.</CardDescription>
            </>
          )}
          {state.kind === 'load-error' && (
            <>
              <CardTitle className="text-2xl">Something went wrong</CardTitle>
              <CardDescription>{state.message}</CardDescription>
            </>
          )}
          {state.kind === 'invalid' && (
            <>
              <CardTitle className="text-2xl">This invitation is no longer available</CardTitle>
              <CardDescription>
                {state.status === 404
                  ? 'We could not find this invitation. Ask the workspace owner to send a new one.'
                  : state.alreadyAccepted
                    ? 'This invitation has already been accepted. Sign in to access the workspace.'
                    : 'This invitation has expired. Ask the workspace owner to send a new one.'}
              </CardDescription>
            </>
          )}
          {(state.kind === 'ready' || state.kind === 'accepting') && (
            <>
              <CardTitle className="text-2xl">Join {organizationName} on AcquisitionOS</CardTitle>
              <CardDescription>
                {invitation?.inviter?.name
                  ? `${invitation.inviter.name} invited you to join ${organizationName}.`
                  : `You have been invited to join ${organizationName}.`}
              </CardDescription>
            </>
          )}
          {state.kind === 'accepted' && (
            <>
              <CardTitle className="text-2xl">You&apos;re in!</CardTitle>
              <CardDescription>
                You have joined {organizationName} as {humanizeRole(state.invitation.role)}.
              </CardDescription>
            </>
          )}
          {state.kind === 'accept-error' && (
            <>
              <CardTitle className="text-2xl">Invitation not accepted</CardTitle>
              <CardDescription>{state.message}</CardDescription>
            </>
          )}
        </CardHeader>

        <CardContent className="space-y-4">
          {state.kind === 'loading' && (
            <div className="flex items-center justify-center gap-2 text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              <span className="text-sm">Checking your invitation…</span>
            </div>
          )}

          {state.kind === 'load-error' && (
            <Button onClick={() => void load()} className="w-full">
              Try again
            </Button>
          )}

          {(state.kind === 'ready' || state.kind === 'accepting') && invitation && (
            <div className="space-y-4">
              <div className="rounded-lg border bg-muted/40 p-4 space-y-2 text-sm">
                <div className="flex items-center gap-2 text-foreground">
                  <Mail className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
                  <span data-testid="invited-email">{invitation.email}</span>
                </div>
                <div className="flex items-center gap-2 text-foreground">
                  <UserPlus className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
                  <span data-testid="invited-role">Invited as {humanizeRole(invitation.role)}</span>
                </div>
                {invitation.expiresAt && (
                  <div className="flex items-center gap-2 text-muted-foreground">
                    <Clock className="h-4 w-4" aria-hidden="true" />
                    <span>Expires {formatDate(invitation.expiresAt)}</span>
                  </div>
                )}
              </div>

              {state.kind === 'ready' && !state.sessionChecked && (
                <p className="text-sm text-muted-foreground text-center">Checking your session…</p>
              )}

              {state.kind === 'ready' && state.sessionChecked && state.authed && (
                <Button onClick={() => void accept(invitation)} className="w-full">
                  Accept invitation
                  <ArrowRight className="ml-2 h-4 w-4" aria-hidden="true" />
                </Button>
              )}

              {state.kind === 'ready' && state.sessionChecked && !state.authed && (
                <div className="space-y-3">
                  <p className="text-sm text-muted-foreground text-center">
                    Sign in with the invited email address to accept.
                  </p>
                  <Button asChild className="w-full">
                    <Link href="/?auth=signin" data-testid="signin-link">Sign in to accept</Link>
                  </Button>
                  <Button asChild variant="outline" className="w-full">
                    <Link href="/?auth=signup">Create an account</Link>
                  </Button>
                  <p className="text-xs text-muted-foreground text-center">
                    After signing in, return to this page — invitation links stay valid for 7 days.
                  </p>
                </div>
              )}

              {state.kind === 'accepting' && (
                <Button disabled className="w-full">
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />
                  Accepting…
                </Button>
              )}
            </div>
          )}

          {state.kind === 'accepted' && (
            <div className="flex items-center justify-center gap-2 text-sm text-foreground">
              <CheckCircle2 className="h-5 w-5 text-primary" aria-hidden="true" />
              <span>Welcome aboard — your membership is active.</span>
            </div>
          )}
          {state.kind === 'accepted' && (
            <Button asChild className="w-full">
              <Link href="/" data-testid="goto-app">Go to AcquisitionOS</Link>
            </Button>
          )}

          {state.kind === 'accept-error' && (
            <div className="space-y-3">
              {state.status === 403 && (
                <div className="flex items-start gap-2 rounded-lg border border-amber-300/60 bg-amber-500/10 p-3 text-sm text-foreground">
                  <AlertTriangle className="mt-0.5 h-4 w-4 text-amber-500 shrink-0" aria-hidden="true" />
                  <span>
                    This invitation was issued to{' '}
                    <strong data-testid="mismatch-email">{state.invitation.email}</strong>. Sign in with that
                    email address, then return to this page.
                  </span>
                </div>
              )}
              {state.status === 401 && (
                <div className="flex items-start gap-2 rounded-lg border border-amber-300/60 bg-amber-500/10 p-3 text-sm text-foreground">
                  <AlertTriangle className="mt-0.5 h-4 w-4 text-amber-500 shrink-0" aria-hidden="true" />
                  <span>Your session expired. Sign in again, then return to this page.</span>
                </div>
              )}
              {state.status === 401 && (
                <Button asChild variant="outline" className="w-full">
                  <Link href="/?auth=signin">Sign in</Link>
                </Button>
              )}
              {state.status !== 401 && (
                <Button onClick={() => void accept(state.invitation)} className="w-full">
                  Try again
                </Button>
              )}
            </div>
          )}
        </CardContent>
      </Card>

      <p className="mt-6 text-center text-xs text-muted-foreground max-w-md">
        If you were not expecting this invitation, you can safely ignore this page.
      </p>
    </main>
  );
}

export default function InviteAcceptPage() {
  return (
    <Suspense
      fallback={
        <main className="min-h-screen flex flex-col items-center justify-center bg-background px-4">
          <div className="flex items-center gap-2 text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            <span className="text-sm">Loading your invitation…</span>
          </div>
        </main>
      }
    >
      <AcceptInvitationInner />
    </Suspense>
  );
}
