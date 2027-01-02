import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { db } from '@/lib/db';
import { canUserAccessLead } from '@/lib/lead-resolution';
import { executeAICompletion } from '@/lib/ai/ai-provider';
import {
  buildSenderSignatureBlock,
  applySenderSignatureToFields,
} from '@/lib/ai/sender-signature';
import { loadSenderProfile } from '@/lib/ai/outreach-generator';
import { buildPersonalContextBlockForUser } from '@/lib/personal-context';

// POST /api/leads/[id]/outreach - Generate personalized outreach messages
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  return withAuth(request, async (user) => {
  try {
    const { id } = await params;
    const body = await request.json();
    const { channel } = body;

    const validChannels = ['email', 'whatsapp', 'linkedin', 'instagram'];
    if (!channel || !validChannels.includes(channel)) {
      return NextResponse.json(
        { error: `channel is required. Valid channels: ${validChannels.join(', ')}` },
        { status: 400 }
      );
    }

    const lead = await db.lead.findUnique({
      where: { id },
      include: {
        communications: { orderBy: { createdAt: 'desc' }, take: 5 },
      },
    });

    if (!lead) {
      return NextResponse.json({ error: 'Lead not found' }, { status: 404 });
    }

    // ACCOUNT ISOLATION: generated messages embed the lead's profile and
    // prior communication content — owner / same non-null org only.
    if (!canUserAccessLead(lead, user)) {
      return NextResponse.json({ error: 'Not authorized' }, { status: 403 });
    }

    // Both outputs use the authenticated user's provider policy.

    // SENDER IDENTITY: the authenticated user's own profile (never the
    // lead's, never sample data). Injected into the prompt so the model
    // signs with real details, and every returned string is post-processed
    // so a model-emitted "[Your Name]" placeholder can never survive.
    const senderProfile = await loadSenderProfile(user.id);
    const senderBlock = buildSenderSignatureBlock(senderProfile);

    // USER PERSONAL CONTEXT: same authoritative self-description the manual
    // outreach path uses — keeps every generation channel consistent.
    const personalContextBlock = await buildPersonalContextBlockForUser(user.id);

    // Build context with analysis
    const leadContext = `
Business Name: ${lead.businessName}
Owner: ${lead.ownerName || 'Unknown'}
Website: ${lead.website || 'No website'}
City: ${lead.city || 'Unknown'}, Country: ${lead.country || 'Unknown'}
Niche: ${lead.niche || 'Unknown'}
Digital Weaknesses: ${lead.digitalWeaknesses || 'Not yet analyzed'}
Opportunity Notes: ${lead.opportunityNotes || 'Not yet analyzed'}
Best Channel: ${lead.bestChannel || 'Unknown'}
Outreach Style: ${lead.outreachStyle || 'Unknown'}
Score Reasoning: ${lead.scoreReasoning || 'Not yet analyzed'}
Reply Score: ${lead.replyScore}
Conversion Score: ${lead.conversionScore}
Urgency Score: ${lead.urgencyScore}
Previous Communications: ${lead.communications.length > 0 ? lead.communications.map((c) => `[${c.direction}] ${c.content}`).join('\n') : 'None'}
    `.trim();

    // Channel-specific instructions
    const channelInstructions: Record<string, string> = {
      email: `Write a professional email. Include a compelling subject line. The email should be well-structured with paragraphs. Keep it concise but impactful. End with a clear, low-pressure call to action. Format as: {"subject": "...", "body": "..."}`,
      whatsapp: `Write a WhatsApp message. Keep it short, conversational, and direct. Use a friendly but professional tone. No subject line needed. Format as: {"message": "..."}`,
      linkedin: `Write a LinkedIn connection request message and follow-up. The connection message should be under 300 characters. Include a longer follow-up message. Format as: {"connectionMessage": "...", "followUpMessage": "..."}`,
      instagram: `Write an Instagram DM. Keep it very short, casual, and visual-focused. Instagram messages should feel personal and authentic. Format as: {"message": "..."}`,
    };

    const completion = await executeAICompletion({
      messages: [
        {
          role: 'system',
          content: `You are a world-class business development strategist who writes outreach messages that actually get responses. Your messages are:
- Highly personalized and reference SPECIFIC observations about the target business
- Mention actual business problems you've identified (not generic pain points)
- Explain the concrete business impact of those problems
- Sound human, intelligent, and ROI-focused
- NEVER use generic spam language like "I hope this email finds you well" or "synergy" or "revolutionize"
- Show you've done your homework on their business
- Are concise and respect the reader's time
- Have a clear, specific, low-pressure call to action

${channelInstructions[channel]}

${senderBlock}
${personalContextBlock}

Return ONLY valid JSON.`,
        },
        {
          role: 'user',
          content: `Generate a ${channel} outreach message for this lead:\n\n${leadContext}`,
        },
      ],
    }, user.id, 'lead_outreach_primary');
    if (!completion.success) throw new Error(completion.error || 'AI outreach generation failed');
    const responseText = completion.content || '';

    let messages: Record<string, string>;
    try {
      const jsonMatch = responseText.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        messages = JSON.parse(jsonMatch[0]);
      } else {
        throw new Error('No JSON found in response');
      }
    } catch (parseError) {
      console.error('Failed to parse outreach response:', parseError);
      console.error('Raw response:', responseText);
      return NextResponse.json(
        { error: 'Failed to parse AI outreach results' },
        { status: 500 }
      );
    }

    // Signature personalization: replace any placeholder tokens the model
    // still emitted with the user's real profile values (missing fields are
    // omitted cleanly — the lead's own details are never touched).
    messages = applySenderSignatureToFields(messages, senderProfile);

    // Also generate alternative versions
    const altCompletion = await executeAICompletion({
      messages: [
        {
          role: 'system',
          content: `You are a business outreach specialist. Generate 2 alternative outreach messages for the same lead but with different approaches:
1. A more casual/friendly approach
2. A more data-driven/ROI-focused approach

For each alternative, provide the message in the same format as the original channel.

Return a JSON object: {"casual": {...}, "roi_focused": {...}}

Return ONLY valid JSON.`,
        },
        {
          role: 'user',
          content: `Generate alternative ${channel} outreach messages for this lead:\n\n${leadContext}\n\nOriginal message was: ${JSON.stringify(messages)}`,
        },
      ],
    }, user.id, 'lead_outreach_alternatives');
    if (!altCompletion.success) throw new Error(altCompletion.error || 'AI outreach alternatives failed');
    const altText = altCompletion.content || '';
    let alternatives: Record<string, Record<string, string>> = {};
    try {
      const jsonMatch = altText.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        alternatives = JSON.parse(jsonMatch[0]);
      }
    } catch {
      // Alternatives are optional, don't fail
    }

    alternatives = {
      casual: applySenderSignatureToFields(alternatives.casual || {}, senderProfile),
      roi_focused: applySenderSignatureToFields(alternatives.roi_focused || {}, senderProfile),
    };

    return NextResponse.json({
      channel,
      messages,
      alternatives,
    });
  } catch (error) {
    console.error('Error generating outreach:', error);
    return NextResponse.json(
      { error: 'Failed to generate outreach messages' },
      { status: 500 }
    );
  }
  });
}
