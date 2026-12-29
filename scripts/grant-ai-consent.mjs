#!/usr/bin/env node
// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Owner ops tool: grant ai_processing consent
//
// The ai_processing consent gate (Privacy Settings) is per-account and
// fails closed. Accounts created before the consent system existed
// (or accounts the owner uses day-to-day) have no consent state, so
// every AI feature — lead enrichment, deep analysis, website
// analysis, prospect pipelines — returns "AI processing consent is
// not granted" until consent is granted FOR THAT ACCOUNT.
//
// The normal path is the dashboard: Settings → Privacy → grant
// "AI Processing". This script is the equivalent one-off operation
// for environments where you want to fix it from the CLI (local dev
// DB, restore drills). It writes EXACTLY what the consent API writes:
// __consentState + append-only __consentHistory + an AuditLog row.
//
// Usage:
//   DATABASE_URL="file:./db/custom.db" node scripts/grant-ai-consent.mjs \
//       user1@example.com user2@example.com
//
// Notes:
//   - Idempotent: accounts that already granted ai_processing are
//     reported and skipped.
//   - Only ai_processing is touched; other consent purposes are
//     preserved as-is.
//   - Keep CONSENT_NOTICE_VERSION in sync with
//     src/lib/compliance/consent-contract.ts.
// ═══════════════════════════════════════════════════════════════════

import { PrismaClient } from '@prisma/client';

const CONSENT_NOTICE_VERSION = '2.0';
const STATE_KEY = '__consentState';
const HISTORY_KEY = '__consentHistory';

const emails = process.argv.slice(2).filter((a) => !a.startsWith('-'));
if (emails.length === 0) {
  console.error('Usage: node scripts/grant-ai-consent.mjs <email> [more emails...]');
  process.exit(1);
}

const db = new PrismaClient();

function defaultState(nowIso) {
  // Mirrors getDefaultConsentState() from consent-contract.ts
  const purposes = [
    ['essential_service', true],
    ['ai_processing', false],
    ['marketing_communications', false],
    ['analytics_telemetry', false],
    ['third_party_integrations', false],
  ];
  const state = {};
  for (const [purpose, essential] of purposes) {
    state[purpose] = {
      purpose,
      status: essential ? 'granted' : 'declined',
      grantedAt: essential ? nowIso : null,
      changedAt: nowIso,
      withdrawnAt: null,
      noticeVersion: CONSENT_NOTICE_VERSION,
      source: 'default',
    };
  }
  return state;
}

async function main() {
  for (const email of emails) {
    const user = await db.user.findUnique({ where: { email } });
    if (!user) {
      console.log(`SKIP  ${email} — no such user`);
      continue;
    }

    let settings = await db.userSettings.findUnique({ where: { userId: user.id } });
    let parsed = {};
    if (settings?.notificationPreferences) {
      try {
        parsed = JSON.parse(settings.notificationPreferences);
      } catch {
        parsed = {};
      }
    }

    const nowIso = new Date().toISOString();
    const state = parsed[STATE_KEY] ?? defaultState(nowIso);
    const history = Array.isArray(parsed[HISTORY_KEY]) ? parsed[HISTORY_KEY] : [];

    const current = state.ai_processing;
    if (current?.status === 'granted') {
      console.log(`OK    ${email} — ai_processing already granted (${current.changedAt})`);
      continue;
    }

    const previousStatus = current?.status ?? 'not_set';
    state.ai_processing = {
      purpose: 'ai_processing',
      status: 'granted',
      grantedAt: nowIso,
      changedAt: nowIso,
      withdrawnAt: null,
      noticeVersion: CONSENT_NOTICE_VERSION,
      source: 'api',
    };
    history.push({
      timestamp: nowIso,
      purpose: 'ai_processing',
      action: 'grant',
      previousStatus,
      newStatus: 'granted',
      noticeVersion: CONSENT_NOTICE_VERSION,
      source: 'api',
    });

    const payload = JSON.stringify({ [STATE_KEY]: state, [HISTORY_KEY]: history });

    if (settings) {
      await db.userSettings.update({
        where: { userId: user.id },
        data: { notificationPreferences: payload },
      });
    } else {
      await db.userSettings.create({
        data: { userId: user.id, notificationPreferences: payload },
      });
    }

    await db.auditLog.create({
      data: {
        userId: user.id,
        action: 'gdpr_consent_updated',
        details: JSON.stringify({
          purpose: 'ai_processing',
          action: 'grant',
          previousStatus,
          newStatus: 'granted',
          noticeVersion: CONSENT_NOTICE_VERSION,
          timestamp: nowIso,
          via: 'scripts/grant-ai-consent.mjs',
        }),
        resource: 'consent',
        resourceId: 'ai_processing',
        severity: 'low',
      },
    }).catch(() => {
      // Audit failure must never block the consent update (same rule as the API)
    });

    console.log(`DONE  ${email} — ai_processing consent granted (was ${previousStatus})`);
  }
}

main()
  .catch((e) => { console.error('FAILED:', e); process.exit(1); })
  .finally(() => db.$disconnect());
