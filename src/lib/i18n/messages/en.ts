// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — English message catalog (mandate §19)
//
// KEY NAMING: dot-namespaced by surface. The bounded v1 catalog covers
// the shared app chrome (navigation + common actions/statuses) — the
// first surface that will ship localized once the owner approves UI
// wiring. Every key here MUST exist in hi.ts with a complete
// translation; the parity test (tests/unit/i18n-foundation.test.ts)
// enforces it so a mixed-language interface cannot ship.
// ═══════════════════════════════════════════════════════════════════

export const en = {
  // ── App chrome ──
  'app.name': 'AcquisitionOS',
  'app.tagline': 'Client acquisition, on autopilot',

  // ── Dashboard navigation (matches NAV_ITEMS in dashboard-layout) ──
  'nav.dashboard': 'Dashboard',
  'nav.leads': 'Leads',
  'nav.workflows': 'Workflows',
  'nav.autopilot': 'Autopilot',
  'nav.agents': 'Agents',
  'nav.messaging': 'Messaging',
  'nav.socialDrafts': 'Social Drafts',
  'nav.assistant': 'Assistant',
  'nav.insights': 'Insights',
  'nav.deals': 'Deals',
  'nav.competitors': 'Competitors',
  'nav.metrics': 'Metrics',
  'nav.webhooks': 'Webhooks',
  'nav.providerConfig': 'Provider Config',
  'nav.integrations': 'Integrations',
  'nav.plansAndCredits': 'Plans & Credits',
  'nav.settings': 'Settings',
  'nav.mainNavigation': 'Main navigation',
  'nav.mobileNavigation': 'Mobile navigation',

  // ── Common actions ──
  'action.save': 'Save',
  'action.cancel': 'Cancel',
  'action.delete': 'Delete',
  'action.edit': 'Edit',
  'action.create': 'Create',
  'action.close': 'Close',
  'action.search': 'Search',
  'action.retry': 'Retry',
  'action.refresh': 'Refresh',
  'action.confirm': 'Confirm',
  'action.back': 'Back',
  'action.next': 'Next',
  'action.approve': 'Approve',
  'action.reject': 'Reject',

  // ── Common statuses / feedback ──
  'status.loading': 'Loading…',
  'status.saving': 'Saving…',
  'status.success': 'Done',
  'status.error': 'Something went wrong',
  'status.empty': 'No data yet',
  'status.offline': 'You are offline',
  'status.savedAt': 'Saved at {time}',
  'status.errorAnnouncement': 'Error: {message}',

  // ── Accessibility chrome ──
  'a11y.skipToContent': 'Skip to main content',
  'a11y.openMenu': 'Open menu',
  'a11y.closeMenu': 'Close menu',
} as const;

export type MessageKey = keyof typeof en;
export type MessageCatalog = Record<MessageKey, string>;
