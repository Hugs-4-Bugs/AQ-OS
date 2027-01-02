import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { db } from '@/lib/db';
import { canUserAccessLead } from '@/lib/lead-resolution';
import { executeAICompletion } from '@/lib/ai/ai-provider';
import {
  CANONICAL_PRE_PROPOSAL_STAGES,
  toCanonicalStage,
  type CanonicalLeadStage,
} from '@/lib/lead-stage-vocabulary';

// GET /api/leads/[id]/deals - Get deals for a lead
export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  return withAuth(_request, async (user) => {
  try {
    const { id } = await params;

    // ACCOUNT ISOLATION: deals expose values and the lead's contact info —
    // owner / same non-null org only.
    const lead = await db.lead.findUnique({
      where: { id },
      select: { id: true, userId: true, orgId: true },
    });

    if (!lead) {
      return NextResponse.json({ error: 'Lead not found' }, { status: 404 });
    }
    if (!canUserAccessLead(lead, user)) {
      return NextResponse.json({ error: 'Not authorized' }, { status: 403 });
    }

    const deals = await db.deal.findMany({
      where: { leadId: id },
      orderBy: { createdAt: 'desc' },
      include: {
        lead: {
          select: {
            id: true,
            businessName: true,
            ownerName: true,
            niche: true,
            country: true,
            city: true,
            email: true,
            phone: true,
          },
        },
      },
    });

    return NextResponse.json(deals);
  } catch (error) {
    console.error('Error fetching deals:', error);
    return NextResponse.json(
      { error: 'Failed to fetch deals' },
      { status: 500 }
    );
  }
  });
}

// POST /api/leads/[id]/deals - Create a deal/proposal
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  return withAuth(request, async (user) => {
  try {
    const { id } = await params;
    const body = await request.json();

    const lead = await db.lead.findUnique({
      where: { id },
      include: {
        communications: { orderBy: { createdAt: 'desc' }, take: 3 },
      },
    });

    if (!lead) {
      return NextResponse.json({ error: 'Lead not found' }, { status: 404 });
    }

    // ACCOUNT ISOLATION: proposal generation embeds the lead's profile,
    // notes and communications; deal creation mutates the lead's stage.
    if (!canUserAccessLead(lead, user)) {
      return NextResponse.json({ error: 'Not authorized' }, { status: 403 });
    }

    // DUPLICATE PREVENTION (NEW-01 #222 / EXP-01 cross-stage invariant:
    // retries must not duplicate proposals): refuse creation when an OPEN
    // deal already exists for this lead. A retried/double-submitted create
    // returns 409 with the existing deal id instead of a second proposal.
    // Terminal statuses (accepted/rejected) may always be followed up
    // with a new proposal. Statuses follow VALID_STATUSES in
    // src/app/api/deals/[id]/route.ts.
    const OPEN_DEAL_STATUSES = ['draft', 'sent', 'viewed', 'negotiating'] as const;
    const existingOpenDeal = await db.deal.findFirst({
      where: { leadId: id, status: { in: [...OPEN_DEAL_STATUSES] } },
      select: { id: true, status: true, createdAt: true },
      orderBy: { createdAt: 'desc' },
    });
    if (existingOpenDeal) {
      return NextResponse.json(
        {
          error: 'An open deal already exists for this lead — a duplicate proposal was not created.',
          existingDealId: existingOpenDeal.id,
          existingDealStatus: existingOpenDeal.status,
        },
        { status: 409 }
      );
    }

    // Use LLM to generate professional proposal content
    // Resolve the authenticated user's provider and credential for this proposal.

    const leadContext = `
Business Name: ${lead.businessName}
Owner: ${lead.ownerName || 'Unknown'}
Niche: ${lead.niche || 'Unknown'}
City: ${lead.city || 'Unknown'}, Country: ${lead.country || 'Unknown'}
Digital Weaknesses: ${lead.digitalWeaknesses || 'Unknown'}
Opportunity Notes: ${lead.opportunityNotes || 'Unknown'}
Recent Communications: ${lead.communications.length > 0 ? lead.communications.map((c) => `[${c.direction}] ${c.content}`).join('\n') : 'None'}
    `.trim();

    const projectType = body.projectType || 'Digital Transformation';
    const projectScope = body.projectScope || 'Full scope to be determined';
    const proposedPrice = body.proposedPrice || 0;
    const implementationTimeline = body.implementationTimeline || '4-8 weeks';
    const maintenancePlan = body.maintenancePlan || 'Monthly maintenance package';

    const completion = await executeAICompletion({
      messages: [
        {
          role: 'system',
          content: `You are a professional business proposal writer. Generate a compelling, detailed proposal for a digital transformation project. The proposal should:
- Be specific to the client's business and industry
- Reference their identified digital weaknesses
- Explain the business impact of each proposed solution
- Include clear deliverables and timeline
- Sound professional yet approachable
- Be formatted in markdown

Return the proposal as a string in markdown format.`,
        },
        {
          role: 'user',
          content: `Generate a professional proposal for:

Project Type: ${projectType}
Project Scope: ${projectScope}
Proposed Price: ${proposedPrice} ${body.currency || 'USD'}
Implementation Timeline: ${implementationTimeline}
Maintenance Plan: ${maintenancePlan}

Lead Details:
${leadContext}`,
        },
      ],
    }, user.id, 'lead_proposal_generation');
    if (!completion.success) throw new Error(completion.error || 'AI proposal generation failed');
    const proposalContent = completion.content || '';

    // Create the deal
    const deal = await db.deal.create({
      data: {
        leadId: id,
        status: 'draft',
        projectType,
        projectScope,
        proposedPrice: proposedPrice ? Number(proposedPrice) : null,
        currency: body.currency || 'USD',
        implementationTimeline,
        maintenancePlan,
        proposalContent,
      },
    });

    // Update lead stage to proposal_sent if appropriate (NEW-01 / EXP-01).
    // Canonical vocabulary: persist `proposal_sent` (the seeded pipeline
    // stage), not the UI-only `proposal` — previously this write stored a
    // value the pipeline view could not bucket, and it skipped leads in
    // the real post-meeting stages (`meeting_scheduled`/`meeting_completed`)
    // even though a proposal clearly exists for them.
    const resolvedStage = toCanonicalStage(lead.stage) ?? lead.stage;
    if (CANONICAL_PRE_PROPOSAL_STAGES.includes(resolvedStage as CanonicalLeadStage)) {
      await db.lead.update({
        where: { id },
        data: { stage: 'proposal_sent' },
      });
    }

    return NextResponse.json(deal, { status: 201 });
  } catch (error) {
    console.error('Error creating deal:', error);
    return NextResponse.json(
      { error: 'Failed to create deal' },
      { status: 500 }
    );
  }
  });
}
