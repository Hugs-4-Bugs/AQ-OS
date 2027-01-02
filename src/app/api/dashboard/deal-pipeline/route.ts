import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { db } from '@/lib/db';

// ── Bounds (honesty contract: bounded scans, null instead of guesses) ──

/** Max LeadActivity stage_change rows scanned for the time-per-stage math. */
const TIME_TO_CLOSE_MAX_ACTIVITIES = 500;
/** A stage needs at least this many dwell-time samples to report an average. */
const TIME_TO_CLOSE_MIN_SAMPLES = 3;
/** Stages reported in timeToClose (existing response shape — unchanged). */
const TIME_TO_CLOSE_STAGES = ['discovered', 'contacted', 'discussion', 'negotiation'] as const;
/** Deal statuses that count as won (matches the avgDealSize filter above). */
const WON_DEAL_STATUSES: readonly string[] = ['accepted', 'won'];
const MS_PER_DAY = 24 * 60 * 60 * 1000;

function roundDays(value: number): number {
  return Math.round((value / MS_PER_DAY) * 100) / 100;
}

export async function GET(request: NextRequest) {
  return withAuth(request, async (user) => {
    try {
      const userId = user.id;

      const leads = await db.lead.findMany({
        where: { userId, isActive: true },
        select: { id: true, stage: true, createdAt: true },
      });

      const deals = await db.deal.findMany({
        where: { lead: { userId } },
        select: { status: true, proposedPrice: true, finalPrice: true, createdAt: true },
      });

      // Stage counts
      const stageCounts: Record<string, number> = {};
      for (const lead of leads) {
        stageCounts[lead.stage] = (stageCounts[lead.stage] ?? 0) + 1;
      }

      // Avg deal size
      const closedDeals = deals.filter(d => d.status === 'accepted' || d.status === 'won');
      const avgDealSize = closedDeals.length > 0
        ? closedDeals.reduce((s, d) => s + (d.finalPrice ?? d.proposedPrice ?? 0), 0) / closedDeals.length
        : 0;

      // Win rate
      const wonCount = stageCounts['won'] ?? 0;
      const lostCount = stageCounts['lost'] ?? 0;
      const total = wonCount + lostCount;
      const winRate = total > 0 ? Math.round((wonCount / total) * 100) : 0;

      // Monthly trend (last 6 months)
      const now = new Date();
      const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
      const monthlyTrend: Array<{ month: string; value: number }> = [];
      for (let i = 5; i >= 0; i--) {
        const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
        const monthStr = monthNames[d.getMonth()];
        const leadsInMonth = leads.filter(l => {
          const created = new Date(l.createdAt);
          return created.getMonth() === d.getMonth() && created.getFullYear() === d.getFullYear();
        });
        monthlyTrend.push({ month: monthStr, value: Math.round(leadsInMonth.length * avgDealSize) });
      }
      // monthlyTrendNote: this series is a DERIVED PROJECTION (new
      // leads per month x average deal size), NOT observed revenue —
      // labeled so callers never read it as booked income (#240).
      const monthlyTrendNote =
        'Derived projection: new leads discovered per month × average deal size. Not observed revenue and not a forecast guarantee — no deal has necessarily closed in these months.';

      const stages = [
        { key: 'discovered', count: stageCounts['discovered'] ?? 0, value: (stageCounts['discovered'] ?? 0) * avgDealSize },
        { key: 'contacted', count: stageCounts['contacted'] ?? 0, value: (stageCounts['contacted'] ?? 0) * avgDealSize },
        { key: 'discussion', count: stageCounts['discussion'] ?? 0, value: (stageCounts['discussion'] ?? 0) * avgDealSize },
        { key: 'negotiation', count: stageCounts['negotiation'] ?? 0, value: (stageCounts['negotiation'] ?? 0) * avgDealSize },
        { key: 'won', count: wonCount, value: wonCount * avgDealSize },
        { key: 'lost', count: lostCount, value: lostCount * avgDealSize },
      ];

      const totalPipelineValue = stages.reduce((sum, s) => sum + s.value, 0);

      // ── timeToClose: REAL average days per stage, computed from the
      // recorded stage transitions (LeadActivity stage_change entries).
      // For each lead the transitions are ordered by time; a stage's
      // dwell time is (a) lead creation → first transition for the
      // initial stage and (b) the gap between two consecutive coherent
      // transitions. A stage with fewer than the minimum number of
      // samples reports null — never a hardcoded "plausible" number.
      const stageChangeActivities = await db.leadActivity.findMany({
        where: { type: 'stage_change', lead: { userId, isActive: true } },
        select: { leadId: true, metadata: true, createdAt: true },
        orderBy: { createdAt: 'asc' },
        take: TIME_TO_CLOSE_MAX_ACTIVITIES,
      });

      const leadCreatedAt = new Map(leads.map(l => [l.id, new Date(l.createdAt).getTime()]));
      const transitionsByLead = new Map<string, Array<{ from: string; to: string; at: number }>>();
      for (const activity of stageChangeActivities) {
        let parsed: { fromStage?: unknown; toStage?: unknown };
        try {
          parsed = JSON.parse(activity.metadata ?? '') as { fromStage?: unknown; toStage?: unknown };
        } catch {
          continue;
        }
        if (typeof parsed.toStage !== 'string') continue;
        const entry = {
          from: typeof parsed.fromStage === 'string' ? parsed.fromStage : '',
          to: parsed.toStage,
          at: new Date(activity.createdAt).getTime(),
        };
        const list = transitionsByLead.get(activity.leadId) ?? [];
        list.push(entry);
        transitionsByLead.set(activity.leadId, list);
      }

      const samplesByStage = new Map<string, number[]>();
      const pushSample = (stage: string, daysMs: number) => {
        if (daysMs < 0) return;
        const samples = samplesByStage.get(stage) ?? [];
        samples.push(daysMs);
        samplesByStage.set(stage, samples);
      };
      for (const [leadId, transitions] of transitionsByLead) {
        transitions.sort((a, b) => a.at - b.at);
        const created = leadCreatedAt.get(leadId);
        const first = transitions[0];
        if (created !== undefined && first.from && first.at > created) {
          pushSample(first.from, first.at - created);
        }
        for (let i = 0; i + 1 < transitions.length; i++) {
          if (transitions[i + 1].from !== transitions[i].to) continue; // incoherent gap — skip
          pushSample(transitions[i].to, transitions[i + 1].at - transitions[i].at);
        }
      }

      const timeToClose: Record<string, number | null> = {};
      for (const stage of TIME_TO_CLOSE_STAGES) {
        const samples = samplesByStage.get(stage) ?? [];
        timeToClose[stage] =
          samples.length >= TIME_TO_CLOSE_MIN_SAMPLES
            ? roundDays(samples.reduce((sum, ms) => sum + ms, 0) / samples.length)
            : null;
      }

      // ── avgDealTrend: month-over-month percent change of the average
      // won-deal size (current calendar month vs the previous one).
      // Null when either month has no won deals — no fabricated trend.
      const monthStart = (year: number, month: number) => new Date(year, month, 1).getTime();
      const currentMonthStart = monthStart(now.getFullYear(), now.getMonth());
      const nextMonthStart = monthStart(now.getFullYear(), now.getMonth() + 1);
      const previousMonthStart = monthStart(now.getFullYear(), now.getMonth() - 1);
      const wonDeals = deals.filter(d => WON_DEAL_STATUSES.includes(d.status));
      const dealValue = (d: { proposedPrice: number | null; finalPrice: number | null }) =>
        d.finalPrice ?? d.proposedPrice ?? 0;
      const averageValue = (rows: typeof wonDeals) =>
        rows.length > 0 ? rows.reduce((s, d) => s + dealValue(d), 0) / rows.length : null;
      const currentMonthDeals = wonDeals.filter(d => {
        const created = new Date(d.createdAt).getTime();
        return created >= currentMonthStart && created < nextMonthStart;
      });
      const previousMonthDeals = wonDeals.filter(d => {
        const created = new Date(d.createdAt).getTime();
        return created >= previousMonthStart && created < currentMonthStart;
      });
      const currentAvg = averageValue(currentMonthDeals);
      const previousAvg = averageValue(previousMonthDeals);
      const avgDealTrend =
        currentAvg !== null && previousAvg !== null && previousAvg > 0
          ? Math.round(((currentAvg - previousAvg) / previousAvg) * 1000) / 10
          : null;

      return NextResponse.json({
        data: {
          stages,
          winRate,
          avgDealSize: Math.round(avgDealSize),
          avgDealTrend,
          timeToClose,
          timeToCloseNote: 'computed from recorded stage transitions; stages with fewer than 3 transitions are null',
          avgDealTrendNote: 'month-over-month change in average won-deal size; null when either month has no won deals',
          monthlyTrend,
          monthlyTrendNote,
          totalPipelineValue,
        },
      });
    } catch (error) {
      console.error('[API] Deal pipeline error:', error);
      return NextResponse.json({ data: null, error: 'Failed to fetch pipeline data' }, { status: 500 });
    }
  });
}
