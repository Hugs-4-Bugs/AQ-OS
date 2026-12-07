// Vitest global setup: generate Prisma client and a clean SQLite schema fixture.
// The fixture is local test infrastructure only; no configured/live database is used.

import { execSync } from 'child_process';
import { existsSync, rmSync } from 'fs';
import { join } from 'path';

export default function setup() {
  const schemaPath = join(process.cwd(), 'prisma', 'schema.prisma');
  const fixturePath = join(process.cwd(), 'test-schema.db');
  if (!existsSync(schemaPath)) {
    throw new Error('[global-setup] prisma/schema.prisma is required for tests');
  }

  const baseEnv = { ...process.env, NODE_ENV: 'test' };
  execSync(`npx prisma generate --schema="${schemaPath}"`, {
    stdio: 'inherit',
    timeout: 60000,
    env: baseEnv,
  });

  // Always rebuild this disposable fixture to prevent stale or empty schemas.
  if (existsSync(fixturePath)) rmSync(fixturePath);
  execSync(`npx prisma db push --schema="${schemaPath}" --skip-generate`, {
    stdio: 'inherit',
    timeout: 120000,
    env: { ...baseEnv, DATABASE_URL: `file:${fixturePath}` },
  });
  console.log('[global-setup] Prisma client and isolated SQLite schema fixture are ready');
}
