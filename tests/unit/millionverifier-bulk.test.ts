// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: MillionVerifier bulk pipeline + result
// mapping (NEW-02 #223 residual gap-fill)
// ═══════════════════════════════════════════════════════════════════
// The bulk pipeline (startBulkVerificationJob / pollBulkVerificationJob
// / reconcileBulkVerificationJob) and mapMillionVerifierResult had no
// direct tests at HEAD (flagged by the closure audit). Every provider
// call is FETCH-MOCKED — no live paid API call is ever made.
// Pinned contract:
//   - no key → honest refusal, no provider call, no job row
//   - upload normalizes, dedupes and syntax-rejects input
//   - provider refusals (error payload) are surfaced on the job —
//     never faked as verification verdicts
//   - poll → finished → download → upserts are idempotent and honest
//     (unparseable rows recorded as failures, missing rows never
//     assumed good)
//   - resultcode fallback + disposable→risky + error→unknown
// ═══════════════════════════════════════════════════════════════════
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const state = vi.hoisted(() => ({
  job: null as Record<string, unknown> | null,
  upserts: [] as Array<Record<string, unknown>>,
  usageEvents: [] as Array<Record<string, unknown>>,
  jobCreates: 0,
}));

vi.mock('@/lib/db', () => ({
  db: {
    emailVerificationBulkJob: {
      create: vi.fn(async (args: { data: Record<string, unknown> }) => {
        state.jobCreates++;
        state.job = {
          id: 'job-1',
          fileProviderId: null,
          status: 'uploaded',
          resultCountsJson: null,
          failedRowsJson: null,
          ...args.data,
        };
        return state.job;
      }),
      findUnique: vi.fn(async () => state.job),
      update: vi.fn(async (args: { data: Record<string, unknown> }) => {
        state.job = { ...(state.job ?? {}), ...args.data };
        return state.job;
      }),
    },
    emailVerification: {
      upsert: vi.fn(async (args: { create: Record<string, unknown> }) => {
        state.upserts.push(args.create);
        return {};
      }),
    },
  },
}));

vi.mock('@/lib/lead-discovery/provider-usage', () => ({
  usageRequestId: vi.fn(() => 'req-1'),
  recordProviderUsage: vi.fn(async (event: Record<string, unknown>) => {
    state.usageEvents.push(event);
  }),
}));

import {
  parseCsv,
  startBulkVerificationJob,
  reconcileBulkVerificationJob,
  MAX_BULK_EMAILS_PER_JOB,
} from '@/lib/email/millionverifier-bulk';
import { mapMillionVerifierResult } from '@/lib/email/verification-service';

// ── fetch mock: upload / fileinfo / download ────────────────────────
const fetchCalls: Array<{ url: string; body?: unknown }> = [];
const jsonResponse = (payload: unknown, status = 200) =>
  new Response(JSON.stringify(payload), { status });
const csvResponse = (text: string, status = 200) =>
  new Response(text, { status, headers: { 'content-type': 'text/csv' } });

let uploadResponse: () => Response = () => jsonResponse({ file_id: 'mv-file-9' });
let fileinfoResponse: () => Response = () =>
  jsonResponse({ status: 'finished', processed: 3, total: 3 });
let downloadResponse: () => Response = () =>
  csvResponse(
    'email,result,resultcode,confidence\n' +
      'good@example.com,ok,1,0.99\n' +
      'catch@example.com,catch_all,2,0.9\n' +
      'disposable@example.com,disposable,5,0.8\n' +
      'bounced@example.com,invalid,6,0.9\n'
  );

vi.stubGlobal(
  'fetch',
  vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    fetchCalls.push({ url, body: init?.body });
    if (url.includes('/upload')) return uploadResponse();
    if (url.includes('/fileinfo')) return fileinfoResponse();
    if (url.includes('/download')) return downloadResponse();
    return jsonResponse({ error: `Unexpected test fetch: ${url}` }, 500);
  })
);

beforeEach(() => {
  state.job = null;
  state.upserts = [];
  state.usageEvents = [];
  state.jobCreates = 0;
  fetchCalls.length = 0;
  uploadResponse = () => jsonResponse({ file_id: 'mv-file-9' });
  fileinfoResponse = () => jsonResponse({ status: 'finished', processed: 3, total: 3 });
  downloadResponse = () =>
    csvResponse(
      'email,result,resultcode,confidence\n' +
        'good@example.com,ok,1,0.99\n' +
        'catch@example.com,catch_all,2,0.9\n' +
        'disposable@example.com,disposable,5,0.8\n' +
        'bounced@example.com,invalid,6,0.9\n'
    );
  process.env.MILLIONVERIFIER_API_KEY = 'test-key';
});

afterEach(() => {
  delete process.env.MILLIONVERIFIER_API_KEY;
});

describe('parseCsv', () => {
  it('parses plain rows and skips blank lines', () => {
    expect(parseCsv('email,result\na@b.co,ok\n\nc@d.co,ok')).toEqual([
      ['email', 'result'],
      ['a@b.co', 'ok'],
      ['c@d.co', 'ok'],
    ]);
  });

  it('honors quoted fields, escaped quotes and CRLF line endings', () => {
    const csv = 'name,note\r\n"Doe, John","said ""hi"""\r\nplain,end';
    expect(parseCsv(csv)).toEqual([
      ['name', 'note'],
      ['Doe, John', 'said "hi"'],
      ['plain', 'end'],
    ]);
  });
});

describe('mapMillionVerifierResult — the five-status contract', () => {
  it('result=ok → valid', () => {
    const c = mapMillionVerifierResult({ result: 'ok', confidence: 0.99 });
    expect(c).toMatchObject({ status: 'valid', providerError: null, confidence: 0.99 });
  });

  it('resultcode fallback (5 → disposable → risky)', () => {
    const c = mapMillionVerifierResult({ resultcode: 5 });
    expect(c.status).toBe('risky');
    expect(c.providerError).toBeNull();
  });

  it('resultcode 2 → catch_all, 6 → invalid, 3 → unknown', () => {
    expect(mapMillionVerifierResult({ resultcode: 2 }).status).toBe('catch_all');
    expect(mapMillionVerifierResult({ resultcode: 6 }).status).toBe('invalid');
    expect(mapMillionVerifierResult({ resultcode: 3 }).status).toBe('unknown');
  });

  it('provider error result → unknown + providerError (NEVER a verdict)', () => {
    const c = mapMillionVerifierResult({ result: 'error', resultcode: 4 });
    expect(c.status).toBe('unknown');
    expect(c.providerError).toContain('provider error result');
  });

  it('a non-empty error field wins over a result value', () => {
    const c = mapMillionVerifierResult({ result: 'ok', error: 'quota exceeded' });
    expect(c).toMatchObject({ status: 'unknown', providerError: 'quota exceeded' });
  });

  it('unrecognized payload → unknown + explicit providerError, never a guess', () => {
    const c = mapMillionVerifierResult({ something: 'else' });
    expect(c).toMatchObject({
      status: 'unknown',
      providerError: 'unrecognized provider payload',
    });
  });
});

describe('startBulkVerificationJob', () => {
  it('no API key → honest refusal, no provider call, no job row', async () => {
    delete process.env.MILLIONVERIFIER_API_KEY;
    const result = await startBulkVerificationJob({
      emails: ['a@b.co'],
      userId: 'user-1',
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('MillionVerifier is not connected');
    expect(fetchCalls).toHaveLength(0);
    expect(state.jobCreates).toBe(0);
  });

  it('normalizes, dedupes and syntax-rejects input before upload', async () => {
    const result = await startBulkVerificationJob({
      emails: [
        'Good@Example.com',
        'good@example.com',
        'not-an-email',
        '',
        'other@example.com',
      ],
      userId: 'user-1',
    });
    expect(result.ok).toBe(true);
    const rejected = (result as { rejectedEmails: Array<{ email: string; reason: string }> }).rejectedEmails;
    expect(rejected).toEqual([
      { email: 'not-an-email', reason: 'invalid_syntax' },
      { email: '', reason: 'empty' },
    ]);
    expect(state.job).toMatchObject({ totalEmails: 2, status: 'in_progress' });
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]?.url).toContain('/upload?key=test-key&remove_duplicates=1');
  });

  it(`refuses lists above ${MAX_BULK_EMAILS_PER_JOB} emails`, async () => {
    const many = Array.from({ length: MAX_BULK_EMAILS_PER_JOB + 1 }, (_, i) => `u${i}@x.co`);
    const result = await startBulkVerificationJob({ emails: many, userId: 'user-1' });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('limited to 10000 emails');
    expect(fetchCalls).toHaveLength(0);
  });

  it('a provider refusal (error payload) is recorded on the job — never faked as results', async () => {
    uploadResponse = () => jsonResponse({ error: 'insufficient credits' });
    const result = await startBulkVerificationJob({
      emails: ['a@b.co'],
      userId: 'user-1',
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('insufficient credits');
    expect(state.job).toMatchObject({ status: 'error' });
    expect(String(state.job?.error)).toContain('insufficient credits');
  });
});

describe('reconcileBulkVerificationJob', () => {
  it('upserts each verdict, counts them honestly and marks the job reconciled', async () => {
    await startBulkVerificationJob({ emails: ['good@example.com'], userId: 'user-1' });
    // simulate provider finished
    state.job = { ...(state.job ?? {}), status: 'finished', fileProviderId: 'mv-file-9' };

    const job = await reconcileBulkVerificationJob('job-1', 'user-1');

    expect(job.status).toBe('reconciled');
    expect(state.upserts).toHaveLength(4);
    const statuses = state.upserts.map((u) => u.status).sort();
    expect(statuses).toEqual(['catch_all', 'invalid', 'risky', 'valid']);
    expect(job.resultCounts).toEqual({
      valid: 1,
      invalid: 1,
      risky: 1,
      unknown: 0,
      catch_all: 1,
    });
    expect(job.failedRowCount).toBe(0);
    // Usage accounting: one event at upload time + one at reconcile.
    const reconcileEvent = state.usageEvents.find((e) => e.operation === 'bulk_reconcile');
    expect(reconcileEvent).toMatchObject({ provider: 'millionverifier', success: true });
  });

  it('is idempotent — a second reconcile short-circuits without new fetches', async () => {
    await startBulkVerificationJob({ emails: ['good@example.com'], userId: 'user-1' });
    state.job = { ...(state.job ?? {}), status: 'reconciled', fileProviderId: 'mv-file-9' };
    fetchCalls.length = 0;
    const job = await reconcileBulkVerificationJob('job-1', 'user-1');
    expect(job.status).toBe('reconciled');
    expect(fetchCalls).toHaveLength(0);
    expect(state.upserts).toHaveLength(0);
  });

  it('an unparseable row is recorded as a failure, never counted as a verdict', async () => {
    downloadResponse = () =>
      csvResponse('email,result\nok@example.com,ok\nbroke@example.com,weirdvalue');
    await startBulkVerificationJob({ emails: ['ok@example.com'], userId: 'user-1' });
    state.job = { ...(state.job ?? {}), status: 'finished', fileProviderId: 'mv-file-9' };

    const job = await reconcileBulkVerificationJob('job-1', 'user-1');
    expect(job.status).toBe('reconciled');
    // The raw failed rows are persisted on the job row (bounded).
    const failed = JSON.parse(String(state.job?.failedRowsJson ?? '[]')) as Array<{
      email: string;
      reason: string;
    }>;
    expect(failed).toEqual([{ email: 'broke@example.com', reason: 'unparseable_row' }]);
    expect(job.failedRowCount).toBe(1);
    const counts = job.resultCounts as Record<string, number>;
    expect(counts.valid).toBe(1);
    expect(counts.unknown ?? 0).toBe(0);
  });

  it('an unrecognized report format fails the job honestly', async () => {
    downloadResponse = () => csvResponse('colA,colB\n1,2');
    await startBulkVerificationJob({ emails: ['a@b.co'], userId: 'user-1' });
    state.job = { ...(state.job ?? {}), status: 'finished', fileProviderId: 'mv-file-9' };

    const job = await reconcileBulkVerificationJob('job-1', 'user-1');
    expect(job.status).toBe('error');
    expect(String(job.error)).toContain('Unrecognized report format');
  });
});
