import '@testing-library/jest-dom/vitest';
import { vi } from 'vitest';
import { copyFileSync, existsSync, mkdirSync } from 'fs';
import { join } from 'path';

// Mock Next.js router
vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: vi.fn(),
    replace: vi.fn(),
    refresh: vi.fn(),
    back: vi.fn(),
    prefetch: vi.fn(),
  }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/',
}));

// Mock Next.js headers/cookies
vi.mock('next/headers', () => ({
  headers: () => new Headers(),
  cookies: () => ({
    get: vi.fn(),
    set: vi.fn(),
    delete: vi.fn(),
  }),
}));

// Clear cached Prisma modules so workers load the generated client from disk.
const prismaCacheKeys = Object.keys(require.cache).filter(
  (key) =>
    key.includes('@prisma/client') ||
    key.includes('.prisma/client') ||
    key.includes('/lib/db') ||
    key.includes('\\\\lib\\\\db')
);
for (const key of prismaCacheKeys) {
  delete require.cache[key];
}

// Each Vitest worker gets its own isolated SQLite database. The global setup
// creates test-schema.db from the checked-in Prisma schema before workers start.
const isolatedDir = join(process.cwd(), '.test-db-isolated');
if (!existsSync(isolatedDir)) {
  mkdirSync(isolatedDir, { recursive: true });
}
const workerDbPath = join(isolatedDir, `unit-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.db`);
const schemaSource = join(process.cwd(), 'test-schema.db');
if (!existsSync(schemaSource)) {
  throw new Error('Vitest schema fixture test-schema.db was not created by global setup');
}
copyFileSync(schemaSource, workerDbPath);
process.env.DATABASE_URL = `file:${workerDbPath}`;
process.env.JWT_SECRET = 'test-jwt-secret-key-for-testing-only-min-32-chars';
process.env.NEXT_PUBLIC_APP_URL = 'http://localhost:3000';
process.env.ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
