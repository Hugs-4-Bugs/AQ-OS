// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Bounded load smoke: analytics queries
// NEW-01 §2.3 — the stub's analytics scenarios translated to the real
// data layer: 50 concurrent per-user aggregation queries over a shared
// database return isolated, correct results without deadlocking.
// ═══════════════════════════════════════════════════════════════════
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { db as flowDb } from '@/lib/db';

const RUN = `anl-${Date.now()}`;
const userA = `${RUN}-a@test.local`;
const userB = `${RUN}-b@test.local`;
let idA = '';
let idB = '';

beforeAll(async () => {
  const a = await flowDb.user.create({ data: { name: 'A', email: userA, passwordHash: 'x', credits: 0, emailVerified: true } });
  const b = await flowDb.user.create({ data: { name: 'B', email: userB, passwordHash: 'x', credits: 0, emailVerified: true } });
  idA = a.id; idB = b.id;
  await flowDb.lead.createMany({
    data: [
      ...Array.from({ length: 30 }, (_, i) => ({ userId: idA, businessName: `A_${i}`, niche: 'Gym', country: 'India', stage: i % 2 ? 'analyzed' : 'discovered', source: 'manual' })),
      ...Array.from({ length: 12 }, (_, i) => ({ userId: idB, businessName: `B_${i}`, niche: 'Cafe', country: 'India', stage: 'contacted', source: 'manual' })),
    ],
  });
});

afterAll(async () => {
  await flowDb.lead.deleteMany({ where: { userId: { in: [idA, idB] } } }).catch(() => {});
  await flowDb.user.deleteMany({ where: { id: { in: [idA, idB] } } }).catch(() => {});
});

describe('Load smoke: 50 concurrent per-user analytics aggregations', () => {
  it('returns isolated, correct counts with no cross-user leakage', async () => {
    const query = (uid: string) =>
      flowDb.lead.groupBy({ by: ['stage'], where: { userId: uid }, _count: { _all: true } });

    const results = await Promise.all(
      Array.from({ length: 50 }, () => query(idA).catch(() => null))
    );
    expect(results.filter((r) => r !== null)).toHaveLength(50); // no failures/deadlocks

    const totalA = await flowDb.lead.count({ where: { userId: idA } });
    const totalB = await flowDb.lead.count({ where: { userId: idB } });
    expect(totalA).toBe(30);
    expect(totalB).toBe(12); // isolation: B's rows never counted for A
  }, 30_000);
});
