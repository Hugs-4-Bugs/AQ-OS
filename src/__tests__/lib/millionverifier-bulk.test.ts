// ═══════════════════════════════════════════════════════════════════
// Unit Tests: MillionVerifier bulk pipeline (#191/#223)
//
// *** MOCKED PROVIDER TESTS — fetch and the database are fully mocked.
// No live paid API call is ever made; live verification requires owner
// approval and a real MILLIONVERIFIER_API_KEY and is reported
// separately. ***
//
// Covers: upload (validation, dedupe, provider error / insufficient
// credits / network failure), polling (in_progress / finished /
// canceled / 403), automatic reconciliation (idempotent upserts by
// email, per-status counts, partial-failure recording, unrecognized
// report format), tenant isolation, and the CSV parser.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { mockFetch } = vi.hoisted(() => ({ mockFetch: vi.fn() }));
vi.stubGlobal('fetch', mockFetch);

vi.mock('@/lib/db', () => {
  const jobRows: Map<string, any> = new Map();
  const verificationRows: Map<string, any> = new Map();
  const usageEvents: any[] = [];
  return {
    __jobRows: jobRows,
    __verificationRows: verificationRows,
    __usageEvents: usageEvents,
    db: {
      emailVerificationBulkJob: {
        create: vi.fn(async ({ data }: any) => {
          const row = { ...data, id: data.id ?? 'job-1', fileProviderId: null, status: data.status ?? 'uploaded', updatedAt: new Date(), finishedAt: null };
          jobRows.set(row.id, row);
          return row;
        }),
        update: vi.fn(async ({ where, data }: any) => {
          const row = jobRows.get(where.id);
          if (!row) throw new Error('job not found');
          Object.assign(row, data);
          return row;
        }),
        findUnique: vi.fn(async ({ where }: any) => jobRows.get(where.id) ?? null),
        findMany: vi.fn(async ({ where, orderBy, take }: any) =>
          [...jobRows.values()]
            .filter((r: any) => (where?.userId ? r.userId === where.userId : true))
            .sort((a: any, b: any) => b.uploadedAt - a.uploadedAt)
            .slice(0, take ?? 20)
        ),
      },
      emailVerification: {
        upsert: vi.fn(async ({ where, create }: any) => {
          verificationRows.set(where.email, create);
          return create;
        }),
        findUnique: vi.fn(async ({ where }: any) => verificationRows.get(where.email) ?? null),
      },
      providerUsageEvent: {
        create: vi.fn(async ({ data }: any) => {
          usageEvents.push(data);
          return data;
        }),
      },
    },
  };
});

import {
  startBulkVerificationJob,
  pollBulkVerificationJob,
  reconcileBulkVerificationJob,
  parseCsv,
  MAX_BULK_EMAILS_PER_JOB,
} from '@/lib/email/millionverifier-bulk';
import * as dbModule from '@/lib/db';

const mockDb = dbModule as any;

const USER = { userId: 'user-a', orgId: 'org-a' };
const ORIGINAL_ENV = { ...process.env };

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockDb.__jobRows.clear();
  mockDb.__verificationRows.clear();
  mockDb.__usageEvents.length = 0;
  process.env.MILLIONVERIFIER_API_KEY = 'test-mv-key';
  process.env.EMAIL_VERIFICATION_PROVIDER = 'millionverifier';
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

// ── CSV parser ──────────────────────────────────────────────────────

describe('parseCsv', () => {
  it('parses simple rows with header', () => {
    const rows = parseCsv('email,result\na@b.co,ok\nc@d.co,invalid');
    expect(rows).toEqual([['email', 'result'], ['a@b.co', 'ok'], ['c@d.co', 'invalid']]);
  });
  it('handles quoted fields with commas and CRLF line endings', () => {
    const rows = parseCsv('email,name\r\n"x@y.co","Smith, John"\r\n');
    expect(rows).toEqual([['email', 'name'], ['x@y.co', 'Smith, John']]);
  });
  it('handles escaped double quotes', () => {
    const rows = parseCsv('"a""b",c');
    expect(rows[0]).toEqual(['a"b', 'c']);
  });
});

// ── startBulkVerificationJob (upload) ───────────────────────────────

describe('startBulkVerificationJob', () => {
  it('refuses honestly when MILLIONVERIFIER_API_KEY is not configured (no job, no provider call)', async () => {
    delete process.env.MILLIONVERIFIER_API_KEY;
    const res = await startBulkVerificationJob({ emails: ['a@b.co'], ...USER });
    expect(res.ok).toBe(false);
    expect(res.error).toContain('MILLIONVERIFIER_API_KEY');
    expect(mockFetch).not.toHaveBeenCalled();
    expect(mockDb.__jobRows.size).toBe(0);
  });

  it('normalizes, deduplicates and syntax-rejects input, returning honest rejectedEmails', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ file_id: 'mv-file-1' }));
    const res = await startBulkVerificationJob({
      emails: ['A@B.co', 'a@b.co', 'not-an-email', '', 'c@d.co'],
      ...USER,
    });
    expect(res.ok).toBe(true);
    expect(res.jobId).toBeTruthy();
    const job = mockDb.__jobRows.get(res.jobId);
    expect(job.totalEmails).toBe(2); // normalized a@b.co + c@d.co
    expect(res.rejectedEmails).toEqual([
      { email: 'not-an-email', reason: 'invalid_syntax' },
      { email: '', reason: 'empty' },
    ]);
  });

  it('refuses lists above the hard per-job ceiling', async () => {
    const emails = Array.from({ length: MAX_BULK_EMAILS_PER_JOB + 1 }, (_, i) => `u${i}@x.co`);
    const res = await startBulkVerificationJob({ emails, ...USER });
    expect(res.ok).toBe(false);
    expect(res.error).toContain(String(MAX_BULK_EMAILS_PER_JOB));
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('uploads a CSV multipart body with the single email column and records the provider file id', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ file_id: 'mv-file-42', error: '' }));
    const res = await startBulkVerificationJob({ emails: ['a@b.co', 'c@d.co'], ...USER });
    expect(res.ok).toBe(true);
    const job = mockDb.__jobRows.get(res.jobId);
    expect(job.fileProviderId).toBe('mv-file-42');
    expect(job.status).toBe('in_progress');

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toContain('https://bulkapi.millionverifier.com/bulkapi/v2/upload');
    expect(url).toContain('remove_duplicates=1');
    expect(init.method).toBe('POST');
    expect(init.body).toBeInstanceOf(FormData);
    const file = (init.body as FormData).get('file_contents') as File;
    expect(file).toBeTruthy();
    const csv = await file.text();
    expect(csv).toBe('email\na@b.co\nc@d.co\n');
  });

  it('surfaces an insufficient-credits provider error with the top-up guidance (never fakes results)', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ error: 'Insufficient credits on your account' }));
    const res = await startBulkVerificationJob({ emails: ['a@b.co'], ...USER });
    expect(res.ok).toBe(false);
    expect(res.status).toBe('error');
    expect(res.error).toContain('insufficient credits');
    expect(res.error).toContain('app.millionverifier.com');
    const job = mockDb.__jobRows.get(res.jobId);
    expect(job.status).toBe('error');
  });

  it('records a job error on network failure during upload', async () => {
    mockFetch.mockRejectedValueOnce(new Error('ECONNRESET'));
    const res = await startBulkVerificationJob({ emails: ['a@b.co'], ...USER });
    expect(res.ok).toBe(false);
    expect(res.status).toBe('error');
    expect(mockDb.__jobRows.get(res.jobId).status).toBe('error');
  });

  it('records usage for a successful upload (bulk units = email count)', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ file_id: 'f1' }));
    await startBulkVerificationJob({ emails: ['a@b.co', 'c@d.co', 'e@f.co'], ...USER });
    const uploadEvent = mockDb.__usageEvents.find((e: any) => e.operation === 'bulk_upload' && e.success);
    expect(uploadEvent).toBeTruthy();
    expect(uploadEvent.units).toBe(3);
    expect(uploadEvent.provider).toBe('millionverifier');
  });
});

// ── pollBulkVerificationJob ─────────────────────────────────────────

describe('pollBulkVerificationJob', () => {
  async function createUploadedJob(fileId = 'mv-1'): Promise<string> {
    mockFetch.mockResolvedValueOnce(jsonResponse({ file_id: fileId }));
    const res = await startBulkVerificationJob({ emails: ['good@x.co', 'bad@x.co', 'disposable@x.co'], ...USER });
    mockFetch.mockReset();
    return res.jobId as string;
  }

  it('never leaks another tenant\'s job (404-equivalent error)', async () => {
    const jobId = await createUploadedJob();
    await expect(pollBulkVerificationJob(jobId, 'user-OTHER')).rejects.toThrow(/not found/i);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('updates progress while the provider reports in_progress', async () => {
    const jobId = await createUploadedJob();
    mockFetch.mockResolvedValueOnce(jsonResponse({ status: 'in_progress', processed: 1, total: 3 }));
    const state = await pollBulkVerificationJob(jobId, USER.userId);
    expect(state.status).toBe('in_progress');
    expect(state.processedCount).toBe(1);
    expect(mockDb.__jobRows.get(jobId).totalEmails).toBe(3);
  });

  it('when finished, automatically reconciles: downloads the report and upserts verdicts by email', async () => {
    const jobId = await createUploadedJob();
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ status: 'finished', processed: 3, total: 3 })) // fileinfo
      .mockResolvedValueOnce(
        new Response(
          'email,result,resultcode,subresult\n' +
            'good@x.co,ok,1,ok\n' +
            'bad@x.co,invalid,6,invalid\n' +
            'disposable@x.co,disposable,5,disposable\n',
          { status: 200, headers: { 'Content-Type': 'text/csv' } }
        )
      );

    const state = await pollBulkVerificationJob(jobId, USER.userId);
    expect(state.status).toBe('reconciled');
    expect(state.resultCounts).toEqual({ valid: 1, invalid: 1, risky: 1, unknown: 0, catch_all: 0 });
    expect(state.failedRowCount).toBe(0);

    const good = mockDb.__verificationRows.get('good@x.co');
    expect(good.status).toBe('valid');
    expect(good.provider).toBe('millionverifier');
    expect(good.source).toBe('provider');
    const bad = mockDb.__verificationRows.get('bad@x.co');
    expect(bad.status).toBe('invalid');
    const disposable = mockDb.__verificationRows.get('disposable@x.co');
    expect(disposable.status).toBe('risky');

    // Download URL used the documented filter=all
    const downloadUrl = (mockFetch.mock.calls[1] as unknown[])[0] as string;
    expect(downloadUrl).toContain('/download?');
    expect(downloadUrl).toContain('filter=all');
  });

  it('marks a canceled job canceled without reconciling', async () => {
    const jobId = await createUploadedJob();
    mockFetch.mockResolvedValueOnce(jsonResponse({ status: 'canceled', processed: 2 }));
    const state = await pollBulkVerificationJob(jobId, USER.userId);
    expect(state.status).toBe('canceled');
    expect(mockDb.__jobRows.get(jobId).status).toBe('canceled');
  });

  it('records an honest error when the provider rejects polling with 403', async () => {
    const jobId = await createUploadedJob();
    mockFetch.mockResolvedValueOnce(new Response('{"error":"wrong key"}', { status: 403 }));
    const state = await pollBulkVerificationJob(jobId, USER.userId);
    expect(state.status).toBe('error');
    expect(state.error).toContain('403');
  });

  it('a transient poll failure does NOT fail the job (retryable state preserved)', async () => {
    const jobId = await createUploadedJob();
    mockFetch.mockRejectedValueOnce(new Error('timeout'));
    const state = await pollBulkVerificationJob(jobId, USER.userId);
    expect(state.status).toBe('in_progress'); // still pollable
    expect(state.error).toContain('Poll failed');
  });
});

// ── reconcileBulkVerificationJob ────────────────────────────────────

describe('reconcileBulkVerificationJob', () => {
  async function createFinishedJob(): Promise<string> {
    mockFetch.mockResolvedValueOnce(jsonResponse({ file_id: 'mv-9' }));
    const res = await startBulkVerificationJob({ emails: ['a@x.co'], ...USER });
    const jobId = res.jobId as string;
    await mockDb.db.emailVerificationBulkJob.update({
      where: { id: jobId },
      data: { status: 'finished' },
    });
    mockFetch.mockReset();
    return jobId;
  }

  it('is idempotent: a reconciled job short-circuits without another download', async () => {
    const jobId = await createFinishedJob();
    await mockDb.db.emailVerificationBulkJob.update({ where: { id: jobId }, data: { status: 'reconciled' } });
    const state = await reconcileBulkVerificationJob(jobId, USER.userId);
    expect(state.status).toBe('reconciled');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('refuses to reconcile a job that is not finished', async () => {
    // Fresh upload: the job is still in_progress.
    mockFetch.mockResolvedValueOnce(jsonResponse({ file_id: 'mv-8' }));
    const res = await startBulkVerificationJob({ emails: ['a@x.co'], ...USER });
    mockFetch.mockReset();
    await expect(reconcileBulkVerificationJob(res.jobId as string, USER.userId)).rejects.toThrow(/not finished/i);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('records unparseable rows as honest partial failures (never silently dropped)', async () => {
    const jobId = await createFinishedJob();
    mockFetch.mockResolvedValueOnce(
      new Response(
        'email,result,resultcode\n' +
          'ok@x.co,ok,1\n' +
          'weird@x.co,banana,77\n' +
          'bad@x.co,invalid,6\n',
        { status: 200 }
      )
    );
    const state = await reconcileBulkVerificationJob(jobId, USER.userId);
    expect(state.status).toBe('reconciled');
    expect(state.failedRowCount).toBe(1);
    const job = mockDb.__jobRows.get(jobId);
    const failed = JSON.parse(job.failedRowsJson);
    expect(failed[0]).toEqual({ email: 'weird@x.co', reason: 'unparseable_row' });
    // Verdicts that DID parse are still persisted
    expect(mockDb.__verificationRows.get('ok@x.co').status).toBe('valid');
    expect(mockDb.__verificationRows.get('bad@x.co').status).toBe('invalid');
  });

  it('fails honestly on an unrecognized report format', async () => {
    const jobId = await createFinishedJob();
    mockFetch.mockResolvedValueOnce(new Response('col1,col2\n1,2\n', { status: 200 }));
    const state = await reconcileBulkVerificationJob(jobId, USER.userId);
    expect(state.status).toBe('error');
    expect(state.error).toContain('Unrecognized report format');
  });

  it('fails honestly on a 404 report download', async () => {
    const jobId = await createFinishedJob();
    mockFetch.mockResolvedValueOnce(new Response('not found', { status: 404 }));
    const state = await reconcileBulkVerificationJob(jobId, USER.userId);
    expect(state.status).toBe('error');
    expect(state.error).toContain('404');
  });

  it('never allows cross-tenant reconciliation', async () => {
    const jobId = await createFinishedJob();
    await expect(reconcileBulkVerificationJob(jobId, 'user-OTHER')).rejects.toThrow(/not found/i);
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
