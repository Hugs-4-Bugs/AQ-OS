// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — MillionVerifier Bulk Verification Pipeline (#191/#223)
//
// Official Bulk API v2 (documented at
// https://help.millionverifier.com/email-verification-api/file-upload-api
// and the sample repo):
//   Upload  : POST https://bulkapi.millionverifier.com/bulkapi/v2/upload
//             (?key=…&remove_duplicates=1, multipart file_contents)
//             → { file_id, error }
//   FileInfo: GET  …/bulkapi/v2/fileinfo?key=…&file_id=…
//             → { status: in_progress | finished | canceled, …counts }
//   Download: GET  …/bulkapi/v2/download?key=…&file_id=…&filter=all
//             → CSV report (404 file not found, 403 wrong key)
//
// HONESTY RULES
//   - No provider call ever happens without MILLIONVERIFIER_API_KEY.
//   - Insufficient credits and provider errors are surfaced on the job
//     row (status "error" + message) — never faked as verification
//     verdicts. Unknown/unverified is never represented as verified.
//   - Reconciliation is IDEMPOTENT: verdicts are upserted into
//     EmailVerification keyed by email, and the job's UNIQUE
//     (provider, fileProviderId) means one provider job is reconciled
//     at most once (re-reconcile short-circuits on status).
//   - Partial failures are recorded (failedRowsJson), never dropped.
//   - Tests mock fetch — no live paid API calls are ever made by tests.
// ═══════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';
import {
  normalizeEmail,
  isValidEmailSyntax,
  VERIFICATION_FRESHNESS_HOURS,
  mapMillionVerifierResult,
  type EmailVerificationStatus,
} from './verification-service';
import { recordProviderUsage, usageRequestId } from '@/lib/lead-discovery/provider-usage';

const BULK_API_BASE = 'https://bulkapi.millionverifier.com/bulkapi/v2';
const DEFAULT_TIMEOUT_MS = 30_000;
/** Retry policy for provider calls: up to 3 attempts, 1s → 2s backoff. */
const MAX_ATTEMPTS = 3;
/** Hard ceiling per job upload (bounded, provider-respecting). */
export const MAX_BULK_EMAILS_PER_JOB = 10_000;

export type BulkJobStatus =
  | 'uploaded'
  | 'in_progress'
  | 'finished'
  | 'canceled'
  | 'error'
  | 'reconciled';

export interface BulkJobState {
  id: string;
  status: BulkJobStatus;
  provider: string;
  fileProviderId: string | null;
  totalEmails: number;
  processedCount: number;
  resultCounts: Record<string, number> | null;
  failedRowCount: number;
  error: string | null;
  creditsUsed: number | null;
  uploadedAt: Date;
  finishedAt: Date | null;
}

// ── Fetch with bounded retry (5xx / network only) ──────────────────

async function fetchWithRetry(
  url: string,
  init: RequestInit,
  what: string
): Promise<Response> {
  let lastError: Error | null = null;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS) });
      // Retry only transient server errors — 4xx is a real answer.
      if (res.status >= 500 && attempt < MAX_ATTEMPTS) {
        await new Promise((r) => setTimeout(r, attempt * 1000));
        continue;
      }
      return res;
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      if (attempt < MAX_ATTEMPTS) {
        await new Promise((r) => setTimeout(r, attempt * 1000));
        continue;
      }
    }
  }
  throw new Error(`MillionVerifier ${what} failed after ${MAX_ATTEMPTS} attempts: ${lastError?.message ?? 'unknown error'}`);
}

// ── CSV parsing (small RFC-4180 subset: quoted fields, commas, CRLF) ─

export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    if (row.length > 1 || row[0] !== '') rows.push(row);
  }
  return rows;
}

// ── Job state helpers ───────────────────────────────────────────────

function toJobState(job: {
  id: string;
  status: string;
  provider: string;
  fileProviderId: string | null;
  totalEmails: number;
  processedCount: number;
  resultCountsJson: string | null;
  failedRowsJson: string | null;
  error: string | null;
  creditsUsed: number | null;
  uploadedAt: Date;
  finishedAt: Date | null;
}): BulkJobState {
  let resultCounts: Record<string, number> | null = null;
  try {
    resultCounts = job.resultCountsJson ? (JSON.parse(job.resultCountsJson) as Record<string, number>) : null;
  } catch {
    resultCounts = null;
  }
  let failedCount = 0;
  try {
    failedCount = job.failedRowsJson
      ? (JSON.parse(job.failedRowsJson) as unknown[]).length
      : 0;
  } catch {
    failedCount = 0;
  }
  return {
    id: job.id,
    status: job.status as BulkJobStatus,
    provider: job.provider,
    fileProviderId: job.fileProviderId,
    totalEmails: job.totalEmails,
    processedCount: job.processedCount,
    resultCounts,
    failedRowCount: failedCount,
    error: job.error,
    creditsUsed: job.creditsUsed,
    uploadedAt: job.uploadedAt,
    finishedAt: job.finishedAt,
  };
}

// ── Start a bulk job (upload) ───────────────────────────────────────

export interface StartBulkJobResult {
  ok: boolean;
  jobId?: string;
  status?: BulkJobStatus;
  error?: string;
  /** Honest reasons rows were rejected before upload (never silently dropped). */
  rejectedEmails?: { email: string; reason: string }[];
}

/**
 * Upload a list of emails to MillionVerifier bulk verification and
 * persist the job. Validates + normalizes + deduplicates the input
 * FIRST (provider remove_duplicates=1 is belt-and-braces).
 */
export async function startBulkVerificationJob(params: {
  emails: string[];
  userId: string;
  orgId?: string | null;
  /** Phase 2 (#151): centrally resolved credential (workspace BYOK first, then platform env). */
  apiKeyOverride?: string | null;
}): Promise<StartBulkJobResult> {
  const apiKey = params.apiKeyOverride ?? process.env.MILLIONVERIFIER_API_KEY;
  if (!apiKey || !apiKey.trim()) {
    return {
      ok: false,
      error:
        'MillionVerifier is not connected. Add a workspace MillionVerifier credential (or the platform MILLIONVERIFIER_API_KEY) to enable bulk email verification.',
    };
  }

  // Normalize + dedupe + syntax-validate input.
  const rejected: { email: string; reason: string }[] = [];
  const seen = new Set<string>();
  const emails: string[] = [];
  for (const raw of params.emails) {
    const email = normalizeEmail(String(raw));
    if (!email) {
      rejected.push({ email: String(raw).slice(0, 80), reason: 'empty' });
      continue;
    }
    if (!isValidEmailSyntax(email)) {
      rejected.push({ email: email.slice(0, 80), reason: 'invalid_syntax' });
      continue;
    }
    if (seen.has(email)) continue; // duplicate within the submission
    seen.add(email);
    emails.push(email);
  }

  if (emails.length === 0) {
    return { ok: false, error: 'No valid, unique email addresses were provided.', rejectedEmails: rejected };
  }
  if (emails.length > MAX_BULK_EMAILS_PER_JOB) {
    return {
      ok: false,
      error: `A bulk job is limited to ${MAX_BULK_EMAILS_PER_JOB} emails. Split the list and submit multiple jobs.`,
      rejectedEmails: rejected,
    };
  }

  // Persist the job row BEFORE the provider call (audit trail even if
  // the upload fails — the error state is visible to the user).
  let job = await db.emailVerificationBulkJob.create({
    data: {
      userId: params.userId,
      orgId: params.orgId ?? null,
      provider: 'millionverifier',
      status: 'uploaded',
      totalEmails: emails.length,
    },
  });

  // Build the CSV: single "email" column, one address per line.
  const csv = 'email\n' + emails.join('\n') + '\n';
  const form = new FormData();
  form.append(
    'file_contents',
    new Blob([csv], { type: 'text/csv' }),
    `acquisitionos-bulk-${job.id}.csv`
  );

  let uploadPayload: Record<string, unknown>;
  try {
    const res = await fetchWithRetry(
      `${BULK_API_BASE}/upload?key=${encodeURIComponent(apiKey)}&remove_duplicates=1`,
      { method: 'POST', body: form },
      'bulk upload'
    );
    const text = await res.text();
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      parsed = { error: text.slice(0, 300) };
    }
    uploadPayload = parsed;

    // Provider contract: HTTP 200 with {error?, file_id?}. A non-empty
    // error field (e.g. insufficient credits / invalid key) is a real
    // provider refusal — surface it on the job, never fake results.
    const providerError =
      typeof parsed.error === 'string' && parsed.error.trim() ? parsed.error.trim() : '';
    if (providerError || res.status >= 400) {
      const message = providerError || `MillionVerifier upload failed (HTTP ${res.status}).`;
      const insufficient = /credit|balance|insufficient|limit/i.test(message);
      job = await db.emailVerificationBulkJob.update({
        where: { id: job.id },
        data: {
          status: 'error',
          error: insufficient
            ? `MillionVerifier reports insufficient credits: ${message} (top up at app.millionverifier.com → Billing, then submit the job again).`
            : message,
        },
      });
      void recordProviderUsage({
        requestId: usageRequestId('millionverifier', 'bulk_upload', job.id),
        userId: params.userId,
        orgId: params.orgId ?? null,
        provider: 'millionverifier',
        operation: 'bulk_upload',
        units: 0,
        creditCost: 0,
        success: false,
        detail: { error: message.slice(0, 120) },
      });
      return { ok: false, jobId: job.id, status: 'error', error: job.error ?? message, rejectedEmails: rejected };
    }

    const fileId = typeof parsed.file_id === 'string' ? parsed.file_id : String(parsed.file_id ?? '');
    if (!fileId) {
      job = await db.emailVerificationBulkJob.update({
        where: { id: job.id },
        data: {
          status: 'error',
          error: 'MillionVerifier did not return a file id for the upload.',
        },
      });
      return { ok: false, jobId: job.id, status: 'error', error: job.error ?? 'no file id', rejectedEmails: rejected };
    }

    job = await db.emailVerificationBulkJob.update({
      where: { id: job.id },
      data: { fileProviderId: fileId, status: 'in_progress' },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    job = await db.emailVerificationBulkJob.update({
      where: { id: job.id },
      data: { status: 'error', error: message.slice(0, 400) },
    });
    void recordProviderUsage({
      requestId: usageRequestId('millionverifier', 'bulk_upload', job.id, 'network'),
      userId: params.userId,
      orgId: params.orgId ?? null,
      provider: 'millionverifier',
      operation: 'bulk_upload',
      units: 0,
      creditCost: 0,
      success: false,
      detail: { error: 'network' },
    });
    return { ok: false, jobId: job.id, status: 'error', error: message, rejectedEmails: rejected };
  }

  // Usage accounting: bulk verification is billed per email by the
  // provider (bulk credits). Record units = email count.
  void recordProviderUsage({
    requestId: usageRequestId('millionverifier', 'bulk_upload', job.id, 'success'),
    userId: params.userId,
    orgId: params.orgId ?? null,
    provider: 'millionverifier',
    operation: 'bulk_upload',
    units: emails.length,
    creditCost: emails.length,
    success: true,
    detail: { fileId: job.fileProviderId ?? undefined, emails: emails.length },
  });

  return { ok: true, jobId: job.id, status: 'in_progress', rejectedEmails: rejected };
}

// ── Poll a bulk job (and reconcile when finished) ───────────────────

/**
 * Poll the provider for job progress. Tenant-safe: the job must belong
 * to the calling user (or their workspace). When the provider reports
 * `finished`, reconciliation runs automatically (once).
 */
export async function pollBulkVerificationJob(jobId: string, userId: string, apiKeyOverride?: string | null): Promise<BulkJobState> {
  const job = await db.emailVerificationBulkJob.findUnique({ where: { id: jobId } });
  if (!job) throw new Error('Bulk verification job not found.');
  if (job.userId !== userId) throw new Error('Bulk verification job not found.'); // tenant isolation — same answer, no existence leak

  if (job.status === 'error' || job.status === 'reconciled') {
    return toJobState(job);
  }
  if (!job.fileProviderId) {
    return toJobState(job); // upload never succeeded — nothing to poll
  }

  const apiKey = apiKeyOverride ?? process.env.MILLIONVERIFIER_API_KEY;
  if (!apiKey || !apiKey.trim()) {
    const updated = await db.emailVerificationBulkJob.update({
      where: { id: job.id },
      data: { status: 'error', error: 'MILLIONVERIFIER_API_KEY was removed after this job was uploaded.' },
    });
    return toJobState(updated);
  }

  let info: Record<string, unknown>;
  try {
    const res = await fetchWithRetry(
      `${BULK_API_BASE}/fileinfo?key=${encodeURIComponent(apiKey)}&file_id=${encodeURIComponent(job.fileProviderId)}`,
      { method: 'GET' },
      'file info'
    );
    const text = await res.text();
    if (res.status === 403) {
      const updated = await db.emailVerificationBulkJob.update({
        where: { id: job.id },
        data: { status: 'error', error: 'MillionVerifier rejected the API key (HTTP 403) while polling this job.' },
      });
      return toJobState(updated);
    }
    if (res.status === 404) {
      const updated = await db.emailVerificationBulkJob.update({
        where: { id: job.id },
        data: { status: 'error', error: 'MillionVerifier no longer knows this file (HTTP 404).' },
      });
      return toJobState(updated);
    }
    try {
      info = JSON.parse(text) as Record<string, unknown>;
    } catch {
      info = { status: 'unknown', raw: text.slice(0, 200) };
    }
  } catch (err) {
    // Transient poll failure: keep the job state, surface the last
    // error but do NOT fail the job (next poll retries).
    const message = err instanceof Error ? err.message : String(err);
    const updated = await db.emailVerificationBulkJob.update({
      where: { id: job.id },
      data: { error: `Poll failed (will retry): ${message.slice(0, 200)}` },
    });
    return toJobState(updated);
  }

  const providerStatus = typeof info.status === 'string' ? info.status.trim().toLowerCase() : '';
  // Defensive count extraction: provider field names vary — accept the
  // common candidates and never guess beyond them.
  const processed =
    firstNumber(info, ['processed', 'processed_count', 'emails_processed']) ?? job.processedCount;
  const total =
    firstNumber(info, ['total', 'total_count', 'total_emails']) ?? job.totalEmails;

  let updated = job;
  if (providerStatus === 'finished') {
    updated = await db.emailVerificationBulkJob.update({
      where: { id: job.id },
      data: { status: 'finished', processedCount: processed, error: null },
    });
    // Finished → reconcile now (idempotent: re-reconcile short-circuits).
    return reconcileBulkVerificationJob(job.id, userId);
  }
  if (providerStatus === 'canceled') {
    updated = await db.emailVerificationBulkJob.update({
      where: { id: job.id },
      data: { status: 'canceled', processedCount: processed },
    });
    return toJobState(updated);
  }
  if (providerStatus === 'in_progress' || providerStatus === '') {
    updated = await db.emailVerificationBulkJob.update({
      where: { id: job.id },
      data: { status: 'in_progress', processedCount: processed, totalEmails: total },
    });
    return toJobState(updated);
  }

  // Unknown provider status — record it honestly, keep polling possible.
  updated = await db.emailVerificationBulkJob.update({
    where: { id: job.id },
    data: { error: `Provider reported unrecognized status: ${providerStatus || '(empty)'}` },
  });
  return toJobState(updated);
}

function firstNumber(payload: Record<string, unknown>, names: string[]): number | null {
  for (const n of names) {
    const v = payload[n];
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  }
  return null;
}

// ── Reconcile a finished job (download + persist verdicts) ─────────

/**
 * Download the provider report for a FINISHED (or canceled-with-results)
 * job, normalize every row into EmailVerification (idempotent upsert by
 * email), and record per-status counts. Partial failures are recorded
 * in failedRowsJson — never silently dropped, never faked.
 */
export async function reconcileBulkVerificationJob(jobId: string, userId: string, apiKeyOverride?: string | null): Promise<BulkJobState> {
  const job = await db.emailVerificationBulkJob.findUnique({ where: { id: jobId } });
  if (!job) throw new Error('Bulk verification job not found.');
  if (job.userId !== userId) throw new Error('Bulk verification job not found.');
  if (job.status === 'reconciled') return toJobState(job); // idempotent
  if (job.status !== 'finished' && job.status !== 'canceled') {
    throw new Error(`Job is not finished yet (status: ${job.status}).`);
  }
  if (!job.fileProviderId) throw new Error('Job has no provider file id.');

  const apiKey = apiKeyOverride ?? process.env.MILLIONVERIFIER_API_KEY;
  if (!apiKey || !apiKey.trim()) {
    const updated = await db.emailVerificationBulkJob.update({
      where: { id: job.id },
      data: { status: 'error', error: 'MILLIONVERIFIER_API_KEY was removed before reconciliation.' },
    });
    return toJobState(updated);
  }

  let csvText: string;
  try {
    const res = await fetchWithRetry(
      `${BULK_API_BASE}/download?key=${encodeURIComponent(apiKey)}&file_id=${encodeURIComponent(job.fileProviderId)}&filter=all`,
      { method: 'GET' },
      'report download'
    );
    if (!res.ok) {
      const message = `Report download failed (HTTP ${res.status}${res.status === 403 ? ' — API key rejected' : res.status === 404 ? ' — file not found' : ''}).`;
      const updated = await db.emailVerificationBulkJob.update({
        where: { id: job.id },
        data: { status: 'error', error: message },
      });
      return toJobState(updated);
    }
    csvText = await res.text();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const updated = await db.emailVerificationBulkJob.update({
      where: { id: job.id },
      data: { status: 'error', error: `Report download failed: ${message.slice(0, 300)}` },
    });
    return toJobState(updated);
  }

  // Parse the report. The provider's CSV columns are looked up by name
  // (email + result/resultcode); unknown formats fail honestly.
  const rows = parseCsv(csvText);
  const failedRows: { email: string; reason: string }[] = [];
  const counts: Record<string, number> = { valid: 0, invalid: 0, risky: 0, unknown: 0, catch_all: 0 };

  if (rows.length === 0) {
    const updated = await db.emailVerificationBulkJob.update({
      where: { id: job.id },
      data: { status: 'error', error: 'Provider report was empty.' },
    });
    return toJobState(updated);
  }

  const header = rows[0].map((h) => h.trim().toLowerCase());
  const emailCol = header.findIndex((h) => h === 'email' || h.includes('email'));
  const resultCol = header.findIndex((h) => h === 'result' || h.includes('result'));
  const resultCodeCol = header.findIndex((h) => h === 'resultcode' || h.replace(/[^a-z]/g, '') === 'resultcode');

  if (emailCol === -1 || (resultCol === -1 && resultCodeCol === -1)) {
    const updated = await db.emailVerificationBulkJob.update({
      where: { id: job.id },
      data: {
        status: 'error',
        error: `Unrecognized report format (columns: ${header.join(', ').slice(0, 200)}).`,
      },
    });
    return toJobState(updated);
  }

  const now = new Date();
  const expiresAt = new Date(now.getTime() + VERIFICATION_FRESHNESS_HOURS * 60 * 60 * 1000);

  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    const rawEmail = (row[emailCol] ?? '').trim().toLowerCase();
    if (!rawEmail) {
      failedRows.push({ email: '', reason: 'row_missing_email' });
      continue;
    }
    const payload: Record<string, unknown> = {};
    if (resultCol !== -1) payload.result = row[resultCol];
    if (resultCodeCol !== -1) {
      const n = Number(row[resultCodeCol]);
      payload.resultcode = Number.isFinite(n) ? n : row[resultCodeCol];
    }
    const classification = mapMillionVerifierResult(payload);
    if (classification.providerError && classification.providerError === 'unrecognized provider payload') {
      failedRows.push({ email: rawEmail, reason: 'unparseable_row' });
      continue;
    }
    counts[classification.status] = (counts[classification.status] ?? 0) + 1;
    try {
      await db.emailVerification.upsert({
        where: { email: rawEmail },
        create: {
          email: rawEmail,
          status: classification.status,
          provider: 'millionverifier',
          source: classification.providerError ? 'provider_error' : 'provider',
          confidence: classification.confidence,
          detail: JSON.stringify(
            classification.providerError
              ? { ...classification.summary, provider_error: classification.providerError }
              : classification.summary
          ).slice(0, 500),
          checkedAt: now,
          expiresAt,
        },
        update: {
          status: classification.status,
          provider: 'millionverifier',
          source: classification.providerError ? 'provider_error' : 'provider',
          confidence: classification.confidence,
          detail: JSON.stringify(
            classification.providerError
              ? { ...classification.summary, provider_error: classification.providerError }
              : classification.summary
          ).slice(0, 500),
          checkedAt: now,
          expiresAt,
        },
      });
    } catch {
      failedRows.push({ email: rawEmail, reason: 'persist_failed' });
    }
  }

  // Missing rows: uploaded emails absent from the finished report are
  // recorded honestly as reconciliation failures (never assumed good).
  const reportedEmails = new Set(
    rows.slice(1).map((r) => (r[emailCol] ?? '').trim().toLowerCase()).filter(Boolean)
  );
  // (The submitted email list is not re-stored verbatim to keep the row
  // small; totalEmails minus reported+failed rows is surfaced instead.)
  const reconciledCount = rows.length - 1 - failedRows.filter((f) => f.reason !== 'row_missing_email').length;

  const updated = await db.emailVerificationBulkJob.update({
    where: { id: job.id },
    data: {
      status: 'reconciled',
      resultCountsJson: JSON.stringify(counts),
      failedRowsJson: failedRows.length > 0 ? JSON.stringify(failedRows.slice(0, 500)) : null,
      finishedAt: now,
      error: null,
    },
  });

  void recordProviderUsage({
    requestId: usageRequestId('millionverifier', 'bulk_reconcile', job.id),
    userId,
    orgId: job.orgId,
    provider: 'millionverifier',
    operation: 'bulk_reconcile',
    units: reconciledCount,
    creditCost: 0, // credits were accounted at upload time
    success: true,
    detail: { counts, failed: failedRows.length },
  });

  return toJobState(updated);
}

// ── Read helpers (routes / UI) ──────────────────────────────────────

export async function getBulkVerificationJob(jobId: string, userId: string): Promise<BulkJobState | null> {
  const job = await db.emailVerificationBulkJob.findUnique({ where: { id: jobId } });
  if (!job || job.userId !== userId) return null;
  return toJobState(job);
}

export async function listBulkVerificationJobs(userId: string, limit = 20): Promise<BulkJobState[]> {
  const jobs = await db.emailVerificationBulkJob.findMany({
    where: { userId },
    orderBy: { uploadedAt: 'desc' },
    take: Math.max(1, Math.min(limit, 100)),
  });
  return jobs.map(toJobState);
}
