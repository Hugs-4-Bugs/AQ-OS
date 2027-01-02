// Runtime smoke test against a FRESH migrate-deploy database.
// Proves the repaired chain produces a database the Prisma client
// (generated from schema.prisma) can actually use: creates rows across
// the previously-missing tables AND the previously-missing columns.
import { PrismaClient } from '@prisma/client';

const db = new PrismaClient();

async function main() {
  const email = `smoke-${Date.now()}@example.com`;
  const user = await db.user.create({
    data: {
      email,
      name: 'Migration Smoke User',
      bio: 'bio-on-fresh-db',           // User.bio  (repair2 column)
      company: 'SmokeCo',                 // User.company (repair2 column)
      plan: 'pro',
    },
  });
  console.log('user created:', user.id, 'bio:', user.bio);

  const lead = await db.lead.create({
    data: {
      userId: user.id,
      businessName: 'Smoke Lead LLC',
      stage: 'new',
      source: 'ai_search',
    },
  });
  console.log('lead created:', lead.id);

  const deal = await db.deal.create({
    data: {
      leadId: lead.id,
      userId: user.id,
      title: 'Deal title on fresh DB',   // Deal.title (repair2 column)
      proposedPrice: 50000,
      status: 'draft',
    },
  });
  console.log('deal created:', deal.id, 'title:', deal.title);

  const wf = await db.autopilotWorkflow.create({
    data: { userId: user.id, name: 'smoke-autopilot', workflowId: `wf-smoke-${Date.now()}` },
  });
  const run = await db.autopilotRun.create({
    data: {
      autopilotId: wf.id,
      userId: user.id,
      status: 'QUEUED',
      trigger: 'manual',
      runKey: `smoke-run-${Date.now()}`,          // unique index from 20261031110000
      idempotencyKey: `smoke-idem-${Date.now()}`,
      correlationId: `smoke-corr-${Date.now()}`,
    },
  });
  console.log('autopilot run created:', run.id, 'status:', run.status);

  const task = await db.task.create({
    data: {
      userId: user.id,
      title: 'Smoke task',
      meetingId: null,
    },
  });
  console.log('task created:', task.id);

  // Task.meetingId (added by 20261230150000 after repair1 creates Task)
  const meeting = await db.meeting.create({
    data: {
      userId: user.id,
      title: 'Smoke meeting',
      leadId: lead.id,
      startDateTime: new Date(),
      endDateTime: new Date(Date.now() + 3600_000),
    },
  });
  await db.task.update({ where: { id: task.id }, data: { meetingId: meeting.id } });
  console.log('task linked to meeting:', meeting.id);

  // AiUsageEvent (created by 20261229100000 as "AIUsageEvent" — SQLite
  // case-insensitive; the client's "AiUsageEvent" must resolve to it)
  const usage = await db.aiUsageEvent.create({
    data: {
      requestId: `smoke-req-${Date.now()}`,
      userId: user.id,
      action: 'smoke',
      provider: 'zai',
      model: 'glm-smoke',
      credentialSource: 'system',
    },
  });
  console.log('AiUsageEvent row created:', usage.id);

  // ProspectPipeline (repair1 table) + step3bStrategyJson (added by 20261230120000)
  const pipeline = await db.prospectPipeline.create({
    data: {
      leadId: lead.id,
      userId: user.id,
      step3bStrategyJson: '{"ok":true}',
    },
  });
  console.log('ProspectPipeline created:', pipeline.id, 'strategy json:', pipeline.step3bStrategyJson);

  // Subscription credits columns (repair2)
  const sub = await db.subscription.create({
    data: {
      userId: user.id,
      plan: 'pro',
      status: 'active',
      creditsTotal: 100,
      creditsUsed: 0,
      creditsRemaining: 100,
    },
  });
  console.log('subscription created with credits:', sub.creditsTotal);

  // Read back via a join-ish query to prove select-level compatibility
  const fullUser = await db.user.findUniqueOrThrow({
    where: { id: user.id },
    include: { deals: { select: { title: true } }, leads: { select: { businessName: true } } },
  });
  console.log('read-back ok — deals:', fullUser.deals.length, 'leads:', fullUser.leads.length);

  console.log('\nALL RUNTIME SMOKE CHECKS PASSED');
}

main()
  .catch((e) => { console.error('SMOKE FAILED:', e.message); process.exitCode = 1; })
  .finally(() => db.$disconnect());
