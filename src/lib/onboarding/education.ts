// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Product Education Registry (NEW-09, issue #215)
// ═══════════════════════════════════════════════════════════════════
//
// Authored educational content for onboarding. Every article describes
// what the product ACTUALLY does — no invented features, no invented
// limits. Where the product has a hard boundary (draft-only social
// outreach, human approval before sending), the article says so
// plainly, because accurate expectations reduce friction better than
// marketing.
// ═══════════════════════════════════════════════════════════════════

export type EducationTopic =
  | '12-stage-workflow'
  | 'ai-vs-user-actions'
  | 'autopilot'
  | 'public-data-grounding'
  | 'channel-limits'
  | 'external-tool-dependencies'
  | 'plans-and-credits';

export interface EducationArticle {
  id: string;
  title: string;
  category: string;
  summary: string;
  /** Markdown-ish body, 2-5 paragraphs. */
  body: string;
  topics: EducationTopic[];
}

export const EDUCATION_TOPICS: EducationTopic[] = [
  '12-stage-workflow',
  'ai-vs-user-actions',
  'autopilot',
  'public-data-grounding',
  'channel-limits',
  'external-tool-dependencies',
  'plans-and-credits',
];

export const EDUCATION_ARTICLES: EducationArticle[] = [
  {
    id: 'the-12-stage-acquisition-workflow',
    title: 'The 12-stage acquisition workflow, explained',
    category: 'Getting started',
    summary:
      'AcquisitionOS walks a research-led path from connecting an account to a tracked deal: connect, discover, research, gaps, opportunity, score, draft, review, send, reply, meet, pipeline.',
    body: `AcquisitionOS is built around one honest idea: acquiring a client is a sequence of small, verifiable steps — not a bulk blast. The guided workflow mirrors how a careful freelancer or agency actually wins work. You connect the accounts you will act from, discover businesses in a niche, read the research, find the gaps you can close, and only then start writing to people.

The twelve stages are: (1) connect an account, (2) discover leads, (3) review the research, (4) find the gaps, (5) view the opportunity report, (6) score and prioritize, (7) personalize outreach, (8) review the draft outreach, (9) send the approved outreach, (10) handle the reply, (11) schedule a meeting, (12) track the pipeline. Each stage in the onboarding guide is marked complete only when a real artifact exists — a lead, an analysis, an approved draft, a meeting, a deal. We never tick a box just because you clicked through a screen.

The reason this matters: outreach written after real research converts and reads like a human wrote it, because it did. Skipping straight to "send messages" is exactly what this product is designed to prevent. Work the stages in order for your first lead; after that you will know which steps you can safely parallelize.

You can follow your progress in the onboarding guide. When every stage has evidence behind it, you have completed one full, real workflow — and the platform records that milestone for you.`,
    topics: ['12-stage-workflow'],
  },
  {
    id: 'what-the-ai-does-vs-what-you-control',
    title: 'What the AI does vs. what YOU control',
    category: 'How it works',
    summary:
      'The AI researches, scores, drafts and coaches. You approve every message before it is sent, and social posts are draft-only by design.',
    body: `Inside AcquisitionOS, AI is an analyst and a writing assistant — never an autonomous sender. The AI's job: search and summarize public business data, score leads, identify weaknesses you could fix, estimate opportunity size, and draft first-touch messages and follow-ups grounded in that research.

Your job is everything that touches a human. Every outbound message starts as a draft. Nothing is sent until you review and approve it. Drafts you dislike are simply edited or discarded — the AI has no path to a recipient that does not run through your explicit approval.

Social channels are even stricter. For platforms like LinkedIn and Instagram, the product does not publish on your behalf at all — it maintains a draft library with per-platform character limits, review states and a handoff flow, and you post manually from your own device. This is deliberate: platform policies restrict automated posting, and hand-typed messages perform better anyway.

The same boundary applies to money and accounts: connecting an email account, approving a draft, and sending are logged, auditable actions tied to your user. If you ever wonder "did the AI just do something?", the answer is always no — check the draft's revision and approval history, and you will find a human decision at every gate.`,
    topics: ['ai-vs-user-actions'],
  },
  {
    id: 'normal-workflow-vs-autopilot',
    title: 'Normal Workflow vs. Autopilot',
    category: 'How it works',
    summary:
      'Normal workflow runs stage by stage with you at every approval gate. Autopilot (Pro/Elite) keeps the same gates — it prepares and queues work for your approval instead of asking at each step.',
    body: `In the Normal Workflow you drive: you run discovery, you open the research, you request drafts, you approve each one, you send, you reply. Every stage waits for you. This is the default and it is the right place to start — you learn what the research means and how the drafts read.

Autopilot is for when that loop has become repetitive. Autopilot continuously discovers leads matching your configured niches, runs the research and prepares outreach for the leads it finds — then stops at the approval gate. Autopilot batches the decisions so you can approve in one place instead of initiating each stage by hand. It does not remove the human gate; it removes the clicking.

Autopilot is a plan feature — check the plan comparison for which tiers include it and how many concurrent workflows each tier allows. Everything Autopilot prepares is visible and inspectable before you approve it, and disabling Autopilot never deletes its history or your leads.

The honest trade-off: Autopilot saves initiation time, but approval time is still yours. If you were hoping for "press button, clients appear", that product does not exist here — and sending without review is the fastest way to burn a niche's goodwill.`,
    topics: ['autopilot'],
  },
  {
    id: 'how-lead-research-uses-public-data',
    title: 'How lead research uses public data',
    category: 'How it works',
    summary:
      'Research reads public web sources — business websites, listings, review presence. Findings distinguish cited evidence from model inference; scores come with explanations.',
    body: `When you analyze a lead, the product fetches and reads what is publicly available: the business's website, its public listings and its visible review footprint. From that it derives concrete findings — website quality, digital maturity, weaknesses like a missing mobile layout or thin reviews — and it records where each finding came from, down to the source URL when one exists.

We are strict about the difference between evidence and inference. "The site has no pricing page" is evidence — a fetchable fact. "They are probably losing mobile customers" is inference, and it is presented as such, with the reasoning attached. Deal-value estimates are labeled as estimates with the signals that produced them. When the data is thin or a page would not load, the research says so instead of guessing confidently — a lead with no public footprint gets "insufficient public data", not a fabricated profile.

This grounding has a practical consequence for you: every gap the research claims, you can verify yourself in a minute by looking at the same public page. We recommend you do exactly that before the first call. When a claim in a draft cannot be verified, edit the draft down to what you can stand behind — prospects can smell unverified flattery, and honest specifics win.

Finally, public data means public data: the product does not scrape private areas, guess private contact details from patterns, or buy data it cannot name the source of. If a contact channel is not publicly offered, the research will say the channel is unavailable rather than inventing an address.`,
    topics: ['public-data-grounding'],
  },
  {
    id: 'channel-limits-and-why',
    title: 'Channel limits and why they exist',
    category: 'Boundaries',
    summary:
      'Sending goes through your connected accounts and inherits their limits. Social platforms are draft-only by design. No automated social posting exists.',
    body: `Email outreach is sent through the email account you connected, under that provider's policies. That means the sending limits are not ours to set — they come from your provider, and the product stays inside them. A message is only marked "sent" after the provider confirms acceptance, and bounces or rejections are recorded as such rather than silently retried into spam.

Social channels are draft-only. The product maintains a social draft library — content sized to each platform's character limits, with a review flow and a handoff step — but it never posts to LinkedIn, Instagram or similar platforms on your behalf. You copy the approved draft and post it yourself. This is a deliberate product boundary, not a missing feature: platform terms restrict automated posting, and automated social outreach is the single fastest way to get an account banned.

Messaging channels such as WhatsApp and Telegram are plan-gated integrations (see the plan comparison) and follow the same principle as email: connected account, provider rules, human-approved content.

The honest consequence: your realistic outreach volume is bounded by what a human-reviewed channel can sustain. The product optimizes the quality of each touch — right lead, right gap, right words — because volume blasting is both against its design and against the platforms' rules.`,
    topics: ['channel-limits'],
  },
  {
    id: 'external-tool-dependencies',
    title: 'External tools the workflow depends on',
    category: 'Boundaries',
    summary:
      'Email sending needs a connected email account; calendar placement needs a connected calendar. Without them the workflow still works — drafts, meetings and records are created, but nothing leaves the system.',
    body: `AcquisitionOS integrates with external providers for two things: sending email and placing calendar events. Both depend on accounts you connect. Until an email account is connected, outreach can be generated, edited and approved, but not sent — the send step is honestly marked blocked in the onboarding guide with instructions to connect one. Until a calendar is connected, meetings can still be created and tracked inside the product; the invite simply is not mirrored to your external calendar.

Other parts of the workflow have no external dependency. Discovery, research, scoring, drafts, pipeline and deal tracking all run on the platform's own data. If an integration is temporarily unavailable — a provider outage, a revoked connection — the product records the failure against that account and keeps your drafts and records intact. Nothing is lost by disconnecting; the artifacts remain and can be sent later from a newly connected account.

What the product deliberately does not do: it does not create social accounts for you, it does not work around a provider's suspension by routing through a different account, and it does not silently retry a failed send into a channel the lead never opted into. When an external tool blocks a step, the step tells you which tool and why.

Check Connected Accounts to see what is linked, when it was last validated, and any provider-reported errors — the same information the send gate uses.`,
    topics: ['external-tool-dependencies'],
  },
  {
    id: 'plans-credits-and-provider-cost',
    title: 'Plans, credits, and the difference between credits and AI provider spend',
    category: 'Billing',
    summary:
      'Credits meter product actions (discovery, analysis, drafts). AI provider spend is tracked separately per usage event. Credits are not currency and never auto-top-up.',
    body: `Your plan defines what is available (features, lead limits, team seats — see the plan comparison) and a monthly credit allocation. Credits are the product's internal meter: each product action has a fixed credit cost, listed in the action-cost table, and every charge lands in your consumption history with a running balance. Reading data — leads, research, history — costs nothing; only actions cost credits.

Credits and money are separate things, on purpose. Credits meter what you do inside the product. The underlying AI provider usage behind AI-powered actions is recorded separately, with its own usage events and recorded provider cost where the adapter reports one. The separation means: your credit balance tells you how much product usage you have left; the provider usage view tells you what the AI work behind your actions actually consumed. One is a plan allowance, the other is telemetry — neither is a wallet.

There are no hidden overages and no automatic top-ups. When your credit balance is too low for an action, the action is rejected with a plain explanation: which check failed, what it would have cost, and what your balance is. Credits only increase through the explicit mechanisms you choose — the monthly plan allocation, rollover where your plan provides it, or a credit add-on you deliberately purchase. A rejection never charges anything.

To see exactly where you stand: the plan comparison shows what each plan includes and where each number comes from; the action-cost table shows every credit price; the consumption history shows every credit movement; and the provider-spend view shows recorded AI usage separately — with an honest "not available" rather than an estimate when provider-side cost data for a period was not recorded.`,
    topics: ['plans-and-credits'],
  },
];

/** All article ids (unique, stable slugs). */
export const EDUCATION_ARTICLE_IDS: string[] = EDUCATION_ARTICLES.map((a) => a.id);

/** One-paragraph summaries for list views (no bodies). */
export function getEducationArticleSummaries(): Array<{
  id: string;
  title: string;
  category: string;
  summary: string;
  topics: EducationTopic[];
}> {
  return EDUCATION_ARTICLES.map(({ id, title, category, summary, topics }) => ({
    id,
    title,
    category,
    summary,
    topics,
  }));
}

/** Full article by id, or undefined. */
export function getEducationArticle(id: string): EducationArticle | undefined {
  return EDUCATION_ARTICLES.find((a) => a.id === id);
}
