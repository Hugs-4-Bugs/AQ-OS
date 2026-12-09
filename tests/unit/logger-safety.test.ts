import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

describe('structured logger safety defaults', () => {
  const mutableEnv = process.env as Record<string, string | undefined>;
  const originalNodeEnv = mutableEnv.NODE_ENV;
  const originalLogLevel = mutableEnv.LOG_LEVEL;
  let stdoutWrite: ReturnType<typeof vi.spyOn>;
  let stderrWrite: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.resetModules();
    mutableEnv.NODE_ENV = 'production';
    delete mutableEnv.LOG_LEVEL;
    stdoutWrite = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    stderrWrite = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    stdoutWrite.mockRestore();
    stderrWrite.mockRestore();
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else mutableEnv.NODE_ENV = originalNodeEnv;
    if (originalLogLevel === undefined) delete mutableEnv.LOG_LEVEL;
    else mutableEnv.LOG_LEVEL = originalLogLevel;
  });

  it('defaults production logs to warn and suppresses info/debug output', async () => {
    const logger = await import('@/lib/logger');
    logger.debug('debug-noise');
    logger.info('info-noise');
    logger.warn('warning-visible');

    expect(stdoutWrite).not.toHaveBeenCalled();
    expect(stderrWrite).toHaveBeenCalledTimes(1);
    expect(String(stderrWrite.mock.calls[0][0])).toContain('warning-visible');
  });

  it('redacts sensitive structured fields and bearer/query credentials', async () => {
    const logger = await import('@/lib/logger');
    logger.warn('provider request failed Bearer abc.def.secret', undefined, {
      authorization: 'Bearer header-secret',
      apiKey: 'api-key-secret',
      prompt: 'private customer prompt',
      metadata: {
        access_token: 'nested-secret',
        safeCode: 'HTTP_503',
      },
    });

    const output = String(stderrWrite.mock.calls[0][0]);
    for (const secret of [
      'abc.def.secret',
      'header-secret',
      'api-key-secret',
      'private customer prompt',
      'nested-secret',
    ]) {
      expect(output).not.toContain(secret);
    }
    expect(output).toContain('[REDACTED]');
    expect(output).toContain('HTTP_503');
  });

  it('falls back to a safe default for an invalid LOG_LEVEL', async () => {
    mutableEnv.LOG_LEVEL = 'verbose';
    vi.resetModules();
    const logger = await import('@/lib/logger');
    logger.info('must-not-log-in-production');
    logger.warn('safe-default-warning');

    expect(stdoutWrite).not.toHaveBeenCalled();
    expect(stderrWrite).toHaveBeenCalledTimes(1);
  });
});
