// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — NEW-12: Access Review Service (least-privilege)
//
// Pulls REAL signals from the database to support periodic access
// reviews: elevated platform/workspace roles, API key lifecycles,
// session ages, recent sensitive-action confirmations and an audit
// summary. Findings are RULE-BASED and documented below — nothing is
// invented; with an empty database the review returns empty lists and
// empty findings, not fabricated zeros-as-if-scanned.
//
// Documented finding rules:
//   never_expiring_api_key    (high)   active API key with expiresAt=null
//   expired_api_key_active    (high)   isActive=true but expiresAt < now
//   api_key_expiring_soon     (low)    expires within 30 days
//   long_lived_session        (medium) non-revoked session older than 30 days
//   stale_elevated_account    (medium) elevated account, no login for 90 days
//   super_admin_without_mfa   (high)   platform super_admin without enabled MFA
// ═══════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';

// ─── Types ───────────────────────────────────────────────────────────

export type FindingSeverity = 'info' | 'low' | 'medium' | 'high';

export interface AccessReviewOptions {
  /** Review lookback window in days (default 90). */
  periodDays?: number;
  /** Fixed "now" for deterministic computation (tests). */
  now?: Date;
}

export interface ElevatedAccount {
  userId: string;
  /** Which real model/field the elevation was read from. */
  source: 'User.role' | 'OrgMember.role';
  role: string;
  /** ISO timestamp since which the elevation has existed (createdAt/joinedAt). */
  since: string;
}

export interface ApiKeyReviewEntry {
  id: string;
  prefix: string;
  owner: string;
  name: string;
  ageDays: number;
  expiresWithinDays: number | null;
  status: string;
  /** Rule outcome: never_expiring | expired_active | expiring_soon | ok */
  flag: 'never_expiring' | 'expired_active' | 'expiring_soon' | 'ok';
}

export interface AccessReviewFinding {
  severity: FindingSeverity;
  code: string;
  detail: string;
  recommendation: string;
}

export interface AccessReviewResult {
  reviewPeriod: { start: string; end: string; days: number };
  elevatedAccounts: ElevatedAccount[];
  apiKeys: ApiKeyReviewEntry[];
  sessionSignals: {
    activeSessions: number;
    longLivedSessions: number;
    oldestActiveSessionDays: number | null;
  };
  sensitiveConfirmationsInPeriod: number;
  auditSummary: {
    totalEvents: number;
    eventsInPeriod: number;
    highOrCriticalInPeriod: number;
  };
  findings: AccessReviewFinding[];
  /** Honest notes about what was and was not scanned. */
  notes: string[];
}

// ─── Rule thresholds (documented) ────────────────────────────────────

/** Platform-level roles that grant administrative reach (RBAC admin roles). */
export const ELEVATED_PLATFORM_ROLES = ['super_admin', 'admin', 'support', 'analytics'] as const;
/** Org-level roles that grant workspace-wide reach. */
export const ELEVATED_ORG_ROLES = ['owner', 'admin'] as const;
/** User.role values that count as elevated (platform + org-level owners/admins). */
export const ELEVATED_USER_ROLES = [...ELEVATED_PLATFORM_ROLES, 'owner'] as const;

export const SESSION_MAX_AGE_DAYS = 30;
export const SESSION_FLAG_AGE_DAYS = 30;
export const STALE_ACCOUNT_LOGIN_DAYS = 90;
export const API_KEY_EXPIRY_SOON_DAYS = 30;

const DAY_MS = 24 * 60 * 60 * 1000;

function daysBetween(a: Date, b: Date): number {
  return Math.floor((a.getTime() - b.getTime()) / DAY_MS);
}

// ─── Review ───────────────────────────────────────────────────────────

export async function getAccessReview(options: AccessReviewOptions = {}): Promise<AccessReviewResult> {
  const periodDays = options.periodDays ?? 90;
  const now = options.now ?? new Date();
  const periodStart = new Date(now.getTime() - periodDays * DAY_MS);

  const findings: AccessReviewFinding[] = [];
  const notes: string[] = [];

  // ── 1. Elevated accounts (User.role + OrgMember.role) ────────────
  const elevatedAccounts: ElevatedAccount[] = [];
  try {
    const users = await db.user.findMany({
      where: { role: { in: [...ELEVATED_USER_ROLES] } },
      select: { id: true, role: true, createdAt: true, isActive: true, lastLoginAt: true },
    });
    for (const user of users) {
      elevatedAccounts.push({
        userId: user.id,
        source: 'User.role',
        role: user.role,
        since: user.createdAt instanceof Date ? user.createdAt.toISOString() : String(user.createdAt),
      });

      // Rule: stale_elevated_account — no successful login for STALE_ACCOUNT_LOGIN_DAYS.
      const lastLogin = user.lastLoginAt instanceof Date ? user.lastLoginAt : null;
      const reference = lastLogin ?? (user.createdAt instanceof Date ? user.createdAt : now);
      const idleDays = daysBetween(now, reference);
      if (user.isActive !== false && idleDays >= STALE_ACCOUNT_LOGIN_DAYS) {
        findings.push({
          severity: 'medium',
          code: 'stale_elevated_account',
          detail: `User ${user.id} holds elevated role "${user.role}" but has not logged in for ${idleDays} days.`,
          recommendation:
            'Confirm the account is still needed; remove the elevated role or deactivate the account if not (least-privilege).',
        });
      }
    }
  } catch (error) {
    notes.push(
      `Elevated user accounts could not be read (${error instanceof Error ? error.message : 'unknown error'}) — reported as empty, not zero-as-scanned.`,
    );
  }

  try {
    const members = await db.orgMember.findMany({
      where: { role: { in: [...ELEVATED_ORG_ROLES] }, status: 'active' },
      select: { userId: true, role: true, joinedAt: true },
    });
    for (const member of members) {
      elevatedAccounts.push({
        userId: member.userId,
        source: 'OrgMember.role',
        role: member.role,
        since: member.joinedAt instanceof Date ? member.joinedAt.toISOString() : String(member.joinedAt),
      });
    }
  } catch (error) {
    notes.push(
      `OrgMember elevations could not be read (${error instanceof Error ? error.message : 'unknown error'}) — reported as empty, not zero-as-scanned.`,
    );
  }

  // ── 2. MFA coverage for platform super_admins (rule input) ──────
  let mfaEnabledUserIds = new Set<string>();
  let mfaReadOk = false;
  try {
    const mfaConfigs = await db.mfaConfig.findMany({
      where: { isEnabled: true },
      select: { userId: true },
    });
    mfaEnabledUserIds = new Set(mfaConfigs.map((c) => c.userId));
    mfaReadOk = true;
  } catch (error) {
    notes.push(
      `MFA configuration could not be read (${error instanceof Error ? error.message : 'unknown error'}) — super_admin MFA findings were skipped, not fabricated.`,
    );
  }

  // Rule: super_admin_without_mfa — only evaluated when the MFA read
  // actually succeeded (an unreadable MFA table must not fabricate findings).
  for (const account of elevatedAccounts) {
    if (
      mfaReadOk &&
      account.source === 'User.role' &&
      account.role === 'super_admin' &&
      !mfaEnabledUserIds.has(account.userId)
    ) {
      findings.push({
        severity: 'high',
        code: 'super_admin_without_mfa',
        detail: `Platform super_admin ${account.userId} has no enabled MFA configuration.`,
        recommendation:
          'Enable MFA immediately (withPermissionAndMfa already blocks sensitive operations for super_admins without MFA — make it moot by enabling MFA).',
      });
    }
  }

  // ── 3. API keys ──────────────────────────────────────────────────
  const apiKeys: ApiKeyReviewEntry[] = [];
  try {
    const keys = await db.apiKey.findMany({
      select: {
        id: true,
        keyPrefix: true,
        userId: true,
        name: true,
        createdAt: true,
        expiresAt: true,
        status: true,
        isActive: true,
        revokedAt: true,
      },
    });
    for (const key of keys) {
      const toTime = (value: Date | string): number =>
        value instanceof Date ? value.getTime() : new Date(value).getTime();
      const ageDays = daysBetween(now, new Date(toTime(key.createdAt)));

      let expiresWithinDays: number | null = null;
      let flag: ApiKeyReviewEntry['flag'] = 'ok';
      if (key.expiresAt) {
        expiresWithinDays = daysBetween(new Date(toTime(key.expiresAt)), now);
        if (expiresWithinDays < 0 && key.isActive !== false && !key.revokedAt) {
          flag = 'expired_active';
        } else if (expiresWithinDays >= 0 && expiresWithinDays <= API_KEY_EXPIRY_SOON_DAYS) {
          flag = 'expiring_soon';
        }
      } else if (key.isActive !== false && !key.revokedAt) {
        flag = 'never_expiring';
      }

      apiKeys.push({
        id: key.id,
        prefix: key.keyPrefix,
        owner: key.userId,
        name: key.name,
        ageDays,
        expiresWithinDays,
        status: key.revokedAt ? 'revoked' : key.isActive === false ? 'disabled' : key.status || 'active',
        flag,
      });
    }
  } catch (error) {
    notes.push(
      `API keys could not be read (${error instanceof Error ? error.message : 'unknown error'}) — reported as empty, not zero-as-scanned.`,
    );
  }

  // Rule: never_expiring_api_key (high).
  for (const key of apiKeys) {
    if (key.flag === 'never_expiring') {
      findings.push({
        severity: 'high',
        code: 'never_expiring_api_key',
        detail: `Active API key "${key.name}" (${key.prefix}…) for owner ${key.owner} has no expiry set (age ${key.ageDays} days).`,
        recommendation: 'Set an expiry or rotate the key via /api/settings/api-keys/[id]/rotate; never-expiring credentials violate least-privilege hygiene.',
      });
    } else if (key.flag === 'expired_active') {
      findings.push({
        severity: 'high',
        code: 'expired_api_key_active',
        detail: `API key "${key.name}" (${key.prefix}…) expired ${Math.abs(key.expiresWithinDays ?? 0)} days ago but is still active.`,
        recommendation: 'Revoke the key via /api/settings/api-keys/[id]/revoke or rotate it.',
      });
    } else if (key.flag === 'expiring_soon') {
      findings.push({
        severity: 'low',
        code: 'api_key_expiring_soon',
        detail: `API key "${key.name}" (${key.prefix}…) expires in ${key.expiresWithinDays} day(s).`,
        recommendation: 'Notify the owner to rotate the key before expiry.',
      });
    }
  }

  // ── 4. Sessions ──────────────────────────────────────────────────
  let activeSessions = 0;
  let longLivedSessions = 0;
  let oldestActiveSessionDays: number | null = null;
  try {
    const sessions = await db.userSession.findMany({
      where: { isRevoked: false },
      select: { id: true, userId: true, createdAt: true, expiresAt: true },
    });
    for (const session of sessions) {
      const createdAt = session.createdAt instanceof Date ? session.createdAt : new Date(String(session.createdAt));
      const ageDays = daysBetween(now, createdAt);
      activeSessions += 1;
      if (oldestActiveSessionDays === null || ageDays > oldestActiveSessionDays) {
        oldestActiveSessionDays = ageDays;
      }
      if (ageDays > SESSION_FLAG_AGE_DAYS) {
        longLivedSessions += 1;
        findings.push({
          severity: 'medium',
          code: 'long_lived_session',
          detail: `Non-revoked session ${session.id} (user ${session.userId}) is ${ageDays} days old — beyond the ${SESSION_MAX_AGE_DAYS}-day session ceiling.`,
          recommendation: 'Revoke stale sessions (user session management: /api/settings/sessions) and confirm the refresh-token ceiling is enforced.',
        });
      }
    }
  } catch (error) {
    notes.push(
      `Sessions could not be read (${error instanceof Error ? error.message : 'unknown error'}) — reported as empty, not zero-as-scanned.`,
    );
  }

  // ── 5. Sensitive action confirmations in the period ──────────────
  let sensitiveConfirmationsInPeriod = 0;
  try {
    sensitiveConfirmationsInPeriod = await db.sensitiveActionConfirmation.count({
      where: { createdAt: { gte: periodStart } },
    });
  } catch (error) {
    notes.push(
      `SensitiveActionConfirmation count could not be read (${error instanceof Error ? error.message : 'unknown error'}) — reported as zero with this note, not as a verified zero.`,
    );
  }

  // ── 6. Audit summary ─────────────────────────────────────────────
  let totalEvents = 0;
  let eventsInPeriod = 0;
  let highOrCriticalInPeriod = 0;
  try {
    [totalEvents, eventsInPeriod, highOrCriticalInPeriod] = await Promise.all([
      db.auditLog.count(),
      db.auditLog.count({ where: { createdAt: { gte: periodStart } } }),
      db.auditLog.count({ where: { createdAt: { gte: periodStart }, severity: { in: ['HIGH', 'CRITICAL'] } } }),
    ]);
  } catch (error) {
    notes.push(
      `Audit summary could not be read (${error instanceof Error ? error.message : 'unknown error'}) — reported as zeros with this note, not as verified zeros.`,
    );
  }

  if (notes.length === 0) {
    notes.push(
      'All review signals were read from the live database for the requested period. Findings are rule-based; no activity data is synthesized.',
    );
  }

  return {
    reviewPeriod: { start: periodStart.toISOString(), end: now.toISOString(), days: periodDays },
    elevatedAccounts,
    apiKeys,
    sessionSignals: { activeSessions, longLivedSessions, oldestActiveSessionDays },
    sensitiveConfirmationsInPeriod,
    auditSummary: { totalEvents, eventsInPeriod, highOrCriticalInPeriod },
    findings,
    notes,
  };
}
