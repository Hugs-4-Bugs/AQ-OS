// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Campaign Instruction Parse API
// POST: Parse natural language instruction into campaign config
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { executeAICompletion } from '@/lib/ai/ai-provider';

export async function POST(request: NextRequest) {
  return withAuth(request, async (user) => {
    try {
      const body = await request.json();
      const { instruction } = body;

      if (!instruction || typeof instruction !== 'string' || !instruction.trim()) {
        return NextResponse.json(
          { error: 'Instruction is required' },
          { status: 400 }
        );
      }

      const parsePrompt = `You are a campaign configuration parser. Parse the following natural language instruction into a structured campaign configuration.

INSTRUCTION: "${instruction.trim()}"

Extract the following fields:
- niche: The business industry/type (e.g., "dentists", "real estate agents", "restaurants")
- country: The country name (e.g., "India", "United States", "United Kingdom")
- city: The city name if mentioned (e.g., "Mumbai", "California", "London")
- maxLeads: Number of leads requested, default 20 if not specified
- tone: Communication tone, one of "professional", "casual", "friendly", "urgent", "formal"
- channel: Preferred outreach channel, one of "email", "whatsapp", "linkedin"

Return ONLY a JSON object with these fields. No markdown, no explanation.
Example: {"niche": "dentists", "country": "India", "city": "Mumbai", "maxLeads": 20, "tone": "professional", "channel": "email"}`;

      const response = await executeAICompletion({
        messages: [
          { role: 'system', content: 'You are a precise data extraction assistant. Return only valid JSON. No markdown formatting.' },
          { role: 'user', content: parsePrompt },
        ],
      }, user.id, 'autonomous_campaign_instruction_parse');

      if (!response.success) {
        throw new Error(response.error || 'AI campaign instruction parsing failed');
      }
      const content = response.content || '{}';

      let cleaned = content.trim();
      if (cleaned.startsWith('```')) {
        cleaned = cleaned.replace(/^```(?:json)?\n?/, '').replace(/\n?```$/, '');
      }

      const parsed = JSON.parse(cleaned);

      const config = {
        niche: String(parsed.niche || '').trim(),
        country: String(parsed.country || '').trim(),
        city: String(parsed.city || '').trim(),
        maxLeads: Math.min(Math.max(parseInt(String(parsed.maxLeads), 10) || 20, 1), 200),
        tone: ['professional', 'casual', 'friendly', 'urgent', 'formal'].includes(parsed.tone)
          ? parsed.tone : 'professional',
        channel: ['email', 'whatsapp', 'linkedin'].includes(parsed.channel)
          ? parsed.channel : 'email',
      };

      return NextResponse.json(config);
    } catch (error) {
      console.error('[CampaignParseAPI] POST error:', error);
      return NextResponse.json(
        { error: 'Failed to parse instruction' },
        { status: 500 }
      );
    }
  });
}
