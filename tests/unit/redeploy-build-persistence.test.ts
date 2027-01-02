/**
 * Post-build standalone cleanup regression test.
 *
 * Runs the real cleanup script against a disposable project tree. It never
 * opens, reads, copies, or asserts against the developer's or production
 * SQLite database. The synthetic fixture contains no customer data.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const temporaryProjects: string[] = [];
const sourceScript = join(process.cwd(), 'scripts', 'clean-standalone.js');

function hash(contents: Buffer | string): string {
  return createHash('sha256').update(contents).digest('hex');
}

function createDisposableProject() {
  const root = mkdtempSync(join(tmpdir(), 'aqos-standalone-test-'));
  temporaryProjects.push(root);

  const scriptsDir = join(root, 'scripts');
  const dbDir = join(root, 'db');
  const standaloneDir = join(root, '.next', 'standalone');
  mkdirSync(scriptsDir, { recursive: true });
  mkdirSync(dbDir, { recursive: true });
  mkdirSync(standaloneDir, { recursive: true });

  // Copy the production script so its __dirname resolves to this fixture.
  copyFileSync(sourceScript, join(scriptsDir, 'clean-standalone.js'));

  // Synthetic bytes only; this is deliberately not a valid or real DB.
  const syntheticDb = Buffer.from('AQ-OS disposable SQLite fixture — no customer data', 'utf8');
  const sourceDbPath = join(dbDir, 'custom.db');
  writeFileSync(sourceDbPath, syntheticDb);

  writeFileSync(join(standaloneDir, 'server.js'), '/* disposable server stub */');
  writeFileSync(
    join(standaloneDir, '.env'),
    [
      'DATABASE_URL=file:/dev/fixture/custom.db',
      'APP_PUBLIC_URL=https://example.test',
      'NEXTAUTH_URL=http://localhost:3000',
      'NEXT_PUBLIC_APP_URL=http://localhost:3000',
      'SYNTHETIC_SECRET=not-a-real-secret',
      '',
    ].join('\n'),
  );
  writeFileSync(join(standaloneDir, 'remove-me.txt'), 'temporary artifact');

  return { root, standaloneDir, sourceDbPath, syntheticDb };
}

afterEach(() => {
  for (const root of temporaryProjects.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('standalone cleanup is non-destructive and environment-safe', () => {
  it('copies only the disposable DB fixture and preserves the source byte-for-byte', () => {
    const { root, standaloneDir, sourceDbPath, syntheticDb } = createDisposableProject();
    const sourceHashBefore = hash(readFileSync(sourceDbPath));

    execFileSync('node', [join(root, 'scripts', 'clean-standalone.js')], {
      cwd: root,
      env: { ...process.env, NODE_ENV: 'test' },
      stdio: 'pipe',
    });

    const sourceAfter = readFileSync(sourceDbPath);
    const targetDbPath = join(standaloneDir, 'db', 'custom.db');
    expect(existsSync(targetDbPath)).toBe(true);
    expect(hash(sourceAfter)).toBe(sourceHashBefore);
    expect(hash(readFileSync(targetDbPath))).toBe(hash(syntheticDb));

    const envAfter = readFileSync(join(standaloneDir, '.env'), 'utf8');
    expect(envAfter).toContain('DATABASE_URL=file:./db/custom.db');
    expect(envAfter).toContain('APP_PUBLIC_URL=https://example.test');
    expect(envAfter).toContain('SYNTHETIC_SECRET=not-a-real-secret');
    expect(envAfter).not.toContain('NEXTAUTH_URL=');
    expect(envAfter).not.toContain('NEXT_PUBLIC_APP_URL=');

    expect(existsSync(join(standaloneDir, 'server.js'))).toBe(true);
    expect(existsSync(join(standaloneDir, 'remove-me.txt'))).toBe(false);
  });
});
