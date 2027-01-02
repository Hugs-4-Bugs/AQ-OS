// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Warmup Provider Registry (NEW-02, issue #226)
//
// HONESTY CONTRACT (this is an ABSTRACTION over candidates, not an
// integration):
//   - NO mailbox-warmup provider is authorized for AcquisitionOS.
//     Nothing in this file connects to, authenticates with, or sends
//     through any third-party system. Every adapter describes an
//     EVALUATED CANDIDATE CLASS from public knowledge only — no
//     integration with any named vendor exists or is implied.
//   - `authorizationState()` returns 'not_authorized' for every
//     adapter today. No code path in this product can return
//     'authorized' — see ACTIVATION_BLOCKER. The type exists so the
//     gate is real code, not a comment.
//   - `performWarmupExchange` ALWAYS throws WarmupNotAuthorizedError.
//     It is declared `Promise<never>` so the compiler enforces that no
//     implementation can silently return a fake "sent" result. When a
//     real, signed provider contract exists, the adapter's return
//     type changes as part of that contract — never before.
//
// Candidate classes, evaluation criteria (exchange authenticity,
// deliverability-research ethics, volume caps, monitoring, data
// handling, cancellation) and the technical/policy/legal considerations
// are documented in docs/product/email/WARMUP-PROVIDER-EVALUATION.md.
// ═══════════════════════════════════════════════════════════════════

/** Mailbox reference passed to a warmup exchange (never a full DB row). */
export interface WarmupMailboxRef {
  id: string;
  emailAddress: string;
  status: string;
  rampStage: number;
  dailyVolumeCap: number;
  sentToday: number;
}

export type WarmupProviderAuthorizationState =
  | 'not_authorized'
  | 'evaluation'
  | 'rejected'
  | 'authorized';

export interface WarmupProviderAdapter {
  /** Registry key (stable, stored on WarmupMailbox.providerKey). */
  key: string;
  displayName: string;
  /** Factual, generic description of the candidate class. */
  description: string;
  capabilities: {
    maxMailboxes: number;
    supportsRampControl: boolean;
    supportsMonitoring: boolean;
    supportsPauseResume: boolean;
  };
  /**
   * Honest authorization state. No adapter today can return
   * 'authorized' — see ACTIVATION_BLOCKER.
   */
  authorizationState(): WarmupProviderAuthorizationState;
  /** What would be required to authorize this provider (documented, not implemented). */
  activationRequirements: string[];
  /**
   * Warmup exchange — MUST throw WarmupNotAuthorizedError until an
   * authorized provider contract exists. Declared Promise<never> so
   * no implementation can fake a successful send.
   */
  performWarmupExchange(input: {
    mailbox: WarmupMailboxRef;
    volume: number;
  }): Promise<never>;
}

/**
 * The single, explicit activation gate for ALL warmup providers.
 * Surfaced verbatim in API responses, the warmup overview and the
 * evaluation document. A provider can only reach 'authorized' when a
 * real contract exists — which this product cannot verify today.
 */
export const ACTIVATION_BLOCKER =
  'No mailbox-warmup provider contract is authorized for AcquisitionOS. Warmup exchanges are NOT operational: no provider has been engaged, no credentials exist, and no warmup email is sent. Activation requires: (1) owner-approved provider selection after the documented evaluation, (2) a signed provider contract covering the warmup exchange, (3) provider credentials provisioned through the secrets manager, (4) legal sign-off on warmup-message policy. See docs/product/email/WARMUP-PROVIDER-EVALUATION.md.';

/** Thrown by every adapter's performWarmupExchange — today, always. */
export class WarmupNotAuthorizedError extends Error {
  readonly providerKey: string | null;

  constructor(providerKey: string | null) {
    super(
      providerKey
        ? `Warmup provider "${providerKey}" is not authorized. ${ACTIVATION_BLOCKER}`
        : ACTIVATION_BLOCKER
    );
    this.name = 'WarmupNotAuthorizedError';
    this.providerKey = providerKey;
  }
}

// ── Evaluated candidate adapters ────────────────────────────────────
//
// Each object models a CANDIDATE CLASS (described generically from
// public knowledge). Neither adapter is connected to anything: no
// vendor was engaged, no credentials exist, and no request of any kind
// is ever issued from this code.

const warmupInboxSaasAdapter: WarmupProviderAdapter = {
  key: 'warmup-inbox-saas',
  displayName: 'Dedicated warmup-exchange SaaS (candidate class)',
  description:
    'Vendors that operate networks of dedicated warmup inboxes that exchange messages with each other to build a sending reputation for a mailbox. This is a candidate CLASS only: AcquisitionOS has engaged no such vendor, holds no credentials, and sends nothing through any such network.',
  capabilities: {
    maxMailboxes: 1,
    supportsRampControl: true,
    supportsMonitoring: true,
    supportsPauseResume: true,
  },
  authorizationState: () => 'not_authorized',
  activationRequirements: [
    'Owner-approved selection of a specific vendor after the documented evaluation (docs/product/email/WARMUP-PROVIDER-EVALUATION.md).',
    'A signed provider contract that covers the warmup exchange, its message content, and its data handling.',
    'Vendor credentials provisioned through the secrets manager (never in code or config files).',
    'Legal sign-off on warmup-message policy, including what the warmup network sends and to whom.',
    'Confirmation that the vendor can enforce AcquisitionOS daily volume caps and pause/resume semantics.',
  ],
  async performWarmupExchange(): Promise<never> {
    throw new WarmupNotAuthorizedError('warmup-inbox-saas');
  },
};

const managedSmtpWarmupAdapter: WarmupProviderAdapter = {
  key: 'managed-smtp-warmup',
  displayName: 'Warmup service bundled with a managed SMTP provider (candidate class)',
  description:
    'Warmup/reputation-building services bundled with managed SMTP sending providers, where the same provider that relays production mail also offers a warmup program. This is a candidate CLASS only: AcquisitionOS has engaged no such provider for warmup, holds no warmup credentials, and sends nothing through any such program.',
  capabilities: {
    maxMailboxes: 1,
    supportsRampControl: true,
    supportsMonitoring: false,
    supportsPauseResume: true,
  },
  authorizationState: () => 'not_authorized',
  activationRequirements: [
    'Owner-approved selection of a specific SMTP provider warmup program after the documented evaluation (docs/product/email/WARMUP-PROVIDER-EVALUATION.md).',
    'A signed provider contract that covers the warmup exchange and separates warmup traffic from production relay billing.',
    'Provider credentials provisioned through the secrets manager (never in code or config files).',
    'Legal sign-off on warmup-message policy, including what the warmup program sends and to whom.',
    'Confirmation of which warmup metrics the provider exposes (monitoring is not supported uniformly across such programs).',
  ],
  async performWarmupExchange(): Promise<never> {
    throw new WarmupNotAuthorizedError('managed-smtp-warmup');
  },
};

const WARMUP_PROVIDERS: readonly WarmupProviderAdapter[] = [
  warmupInboxSaasAdapter,
  managedSmtpWarmupAdapter,
];

/** The evaluated candidate adapters (copies of the frozen objects). */
export function listWarmupProviders(): WarmupProviderAdapter[] {
  return WARMUP_PROVIDERS.map((provider) => ({ ...provider }));
}

/** Find one adapter by registry key, or null. */
export function getWarmupProvider(key: string): WarmupProviderAdapter | null {
  return WARMUP_PROVIDERS.find((provider) => provider.key === key) ?? null;
}
