// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — POST /api/workflows/ai-generate
// Enhancement: AI Workflow Creation via Prompt (Pro & Elite — gated by the
// existing 'workflow_access' entitlement, the same key that gates manual
// workflow creation in POST /api/workflows).
// Parses a plain-English workflow description into a structured workflow
// (name, trigger, steps, conditions, wait times) using Z-AI, then returns
// it as a preview payload. The client saves it through the standard
// POST /api/workflows endpoint, exactly like manually created workflows.
// Costs 5 credits per generation (deducted before generation).
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { deductCredits } from '@/lib/credit-service';
import {
  hasFeatureAccess,
  getUpgradeRequiredPlan,
  type PlanType,
} from '@/lib/entitlement-service';
import { logEntitlementEvent } from '@/lib/billing-audit';
import { loadPersonalContextForAi } from '@/lib/personal-context';
import { validateWebhookUrl } from '@/lib/workflow-webhook';
import { executeAICompletion } from '@/lib/ai/ai-provider';

const AI_WORKFLOW_COST = 5;

// Must match the trigger/action/node vocabularies used by the workflow builder + engine
const VALID_TRIGGER_TYPES = [
  'lead_discovered', 'lead_moved', 'lead_reply', 'gmail_connected',
  'email_received', 'telegram_received', 'whatsapp_received',
  'payment_success', 'trial_ending', 'credits_low', 'ai_completed',
  'webhook', 'scheduled', 'manual',
] as const;

const VALID_ACTION_TYPES = [
  'send_email', 'create_gmail_draft', 'send_telegram', 'send_whatsapp',
  'ai_analysis', 'ai_outreach', 'move_lead_stage', 'update_tags',
  'create_notification', 'wait_delay', 'conditional_branch', 'webhook_call',
  'export_data', 'score_lead', 'add_note', 'notify_low_credits', 'notify_trial_ending',
] as const;

const VALID_NODE_TYPES = ['action', 'condition', 'delay', 'ai_action'] as const;

const SYSTEM_PROMPT = `You are a workflow designer for AcquisitionOS, a client-acquisition automation platform.
Convert a plain-English automation request into a structured workflow definition.

Return ONLY a JSON object (no markdown, no explanation) with this exact shape:
{
  "name": "short workflow name (3-6 words)",
  "description": "one-sentence summary of what the workflow does",
  "triggerType": "<one trigger value>",
  "triggerConfig": {},
  "steps": [
    {
      "nodeType": "delay" | "action" | "ai_action" | "condition",
      "actionType": "<one action value>",
      "title": "human readable step name",
      "config": { }
    }
  ]
}

ALLOWED triggerType values:
- "lead_discovered" (a new lead was discovered)
- "lead_moved" (a lead moved stage)
- "lead_reply" (a lead replied)
- "email_received" (an email was received)
- "gmail_connected" (Gmail account connected)
- "telegram_received" / "whatsapp_received" (message received)
- "payment_success" / "trial_ending" / "credits_low" / "ai_completed"
- "webhook" (webhook call)
- "scheduled" (runs on a schedule — put a cron string in triggerConfig.cron)
- "manual" (manual trigger)

ALLOWED actionType values (pick the closest match):
- "wait_delay" (nodeType MUST be "delay"; config: {"duration": <number>, "unit": "minutes"|"hours"|"days"})
- "send_email" (send an email)
- "create_gmail_draft"
- "send_telegram" / "send_whatsapp"
- "ai_analysis" / "ai_outreach" (AI generates analysis or outreach content; nodeType should be "ai_action"; config may include {"prompt": "what the AI should generate"})
- "move_lead_stage" (config: {"stage": "<stage name like replied|contacted|qualified>"})
- "update_tags" (config: {"tags": ["tag1"]})
- "create_notification"
- "conditional_branch" (nodeType MUST be "condition"; config: {"field": "...", "operator": "=="|"!="|">"|"<"|">="|"<="|"contains", "value": "..."})
- "webhook_call", "export_data", "score_lead", "add_note" (config MUST include {"content": "<the note text to record>"} — a note step without content is invalid),
- "notify_low_credits", "notify_trial_ending"

RULES:
1. Order steps exactly as described by the user.
2. Every "wait X hours/days/minutes" phrase becomes a delay step with wait_delay.
3. Any "using AI" / "personalized" / "generate" phrase becomes an ai_action step with ai_outreach or ai_analysis.
4. Any "if/when condition" phrase becomes a condition step with conditional_branch.
5. Map stage moves to move_lead_stage with the mentioned stage.
6. Keep 2-8 steps. Use the user's wording for titles.
7. webhook_call may ONLY be used when the user's description explicitly contains a real endpoint URL (starting with http:// or https://). If the user asks to "search", "find", "fetch", or "discover" something WITHOUT providing a URL, do NOT invent a URL and do NOT use webhook_call — represent that step as ai_analysis or add_note instead. Never emit placeholder domains such as api.example.com; they cannot be reached.`;

interface GeneratedStep {
  nodeType: string;
  actionType: string;
  title: string;
  config: Record<string, unknown>;
}

interface GeneratedWorkflow {
  name: string;
  description: string;
  triggerType: string;
  triggerConfig: Record<string, unknown>;
  steps: GeneratedStep[];
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

/** Normalize + repair the AI output into a guaranteed-valid workflow structure. */
function normalizeGenerated(raw: Record<string, unknown>): GeneratedWorkflow {
  const triggerTypeRaw = str(raw.triggerType).toLowerCase();
  const triggerType = (VALID_TRIGGER_TYPES as readonly string[]).includes(triggerTypeRaw)
    ? triggerTypeRaw
    : 'manual';

  const triggerConfig =
    raw.triggerConfig && typeof raw.triggerConfig === 'object'
      ? (raw.triggerConfig as Record<string, unknown>)
      : {};

  const rawSteps = Array.isArray(raw.steps) ? raw.steps : [];
  const steps: GeneratedStep[] = [];

  for (const s of rawSteps.slice(0, 10)) {
    if (!s || typeof s !== 'object') continue;
    const step = s as Record<string, unknown>;

    let nodeType = str(step.nodeType).toLowerCase();
    let actionType = str(step.actionType).toLowerCase();
    const title = str(step.title) || 'Untitled step';
    const config =
      step.config && typeof step.config === 'object'
        ? { ...(step.config as Record<string, unknown>) }
        : {};

    // Repair invalid combinations
    if (!(VALID_ACTION_TYPES as readonly string[]).includes(actionType)) {
      actionType = nodeType === 'delay' ? 'wait_delay' : nodeType === 'condition' ? 'conditional_branch' : 'create_notification';
    }
    if (actionType === 'wait_delay') nodeType = 'delay';
    else if (actionType === 'conditional_branch') nodeType = 'condition';
    else if (actionType === 'ai_analysis' || actionType === 'ai_outreach') nodeType = 'ai_action';
    else if (!(VALID_NODE_TYPES as readonly string[]).includes(nodeType)) nodeType = 'action';

    if (actionType === 'wait_delay') {
      config.actionType = 'wait_delay';
      const duration = Number(config.duration);
      config.duration = Number.isFinite(duration) && duration > 0 ? duration : 1;
      if (!['minutes', 'hours', 'days'].includes(String(config.unit))) config.unit = 'hours';
    } else {
      config.actionType = actionType;
    }

    // add_note REQUIRES content at execution time. If the model omitted it,
    // default an informative note so the generated workflow is immediately
    // executable instead of failing its note step with "Note content is
    // required" (the historical normal-run failure).
    if (actionType === 'add_note' && !str(config.content)) {
      config.content = 'Activity recorded by this workflow.';
    }

    // webhook_call REQUIRES a real, reachable endpoint URL (Oct 2026
    // incident fix). When the model invents one — the classic placeholder
    // is https://api.example.com/... — the workflow would save fine and
    // then fail at run time with an opaque network error. Repair it into
    // an honest note step that tells the user to configure the endpoint;
    // the intent is preserved in the step title and note content.
    if (actionType === 'webhook_call') {
      const urlCheck = validateWebhookUrl(config.url);
      if (!urlCheck.valid) {
        const originalUrl = str(config.url);
        actionType = 'add_note';
        nodeType = 'action';
        config.actionType = 'add_note';
        config.content =
          `Webhook step "${title}" needs a real endpoint URL — open this step in the workflow builder and ` +
          `configure it (the placeholder ${originalUrl ? `"${originalUrl}" ` : ''}was removed because it can never respond).`;
        delete config.url;
        delete config.method;
        delete config.headers;
        delete config.params;
        delete config.body;
      }
    }

    steps.push({ nodeType, actionType, title, config });
  }

  if (steps.length === 0) {
    steps.push({
      nodeType: 'ai_action',
      actionType: 'ai_analysis',
      title: 'AI Analysis',
      config: { actionType: 'ai_analysis' },
    });
  }

  const name = str(raw.name) || 'AI Generated Workflow';

  return {
    name: name.substring(0, 80),
    description: str(raw.description).substring(0, 300),
    triggerType,
    triggerConfig,
    steps,
  };
}

/** Build the exact payload shape the workflow builder posts to POST /api/workflows. */
function buildWorkflowPayload(gen: GeneratedWorkflow, status: 'draft' | 'active') {
  const nodes = [
    {
      id: 'trigger',
      type: 'trigger',
      title: gen.triggerType.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()),
      config: gen.triggerConfig,
    },
    ...gen.steps.map((s, i) => ({
      id: `node_${Date.now()}_${i}_${Math.random().toString(36).slice(2, 6)}`,
      type: s.nodeType,
      title: s.title,
      config: s.config,
    })),
  ];
  const actionNodes = nodes.slice(1);
  const edges = actionNodes.map((n, i) => ({
    id: `e_${i}`,
    source: i === 0 ? 'trigger' : actionNodes[i - 1].id,
    target: n.id,
  }));
  const steps = actionNodes.map((n, i) => ({
    type: n.type,
    name: n.title,
    config: n.config,
    order: i,
  }));

  return {
    name: gen.name,
    description: gen.description,
    triggerType: gen.triggerType,
    triggerConfig: gen.triggerConfig,
    nodes,
    edges,
    steps,
    status,
  };
}

export async function POST(request: NextRequest) {
  return withAuth(request, async (user) => {
    try {
      // ── 1. Entitlement gate (server-side enforcement) ─────────────
      // AI workflow creation requires the 'workflow_access' entitlement —
      // enabled on Pro and Elite, disabled on Free and Starter (single
      // source of truth: ENTITLEMENTS in entitlement-service). This keeps
      // backend authorization consistent with the UI gate and with manual
      // workflow creation.
      const userPlan = (user.plan || 'free') as PlanType;
      if (!hasFeatureAccess(userPlan, 'workflow_access')) {
        const requiredPlan = getUpgradeRequiredPlan(userPlan, 'workflow_access');
        await logEntitlementEvent(user.id, 'feature_blocked', {
          feature: 'workflow_access',
          plan: userPlan,
          reason: `Feature 'workflow_access' is not available on the ${userPlan} plan`,
          requiredPlan: requiredPlan || undefined,
        });
        return NextResponse.json(
          {
            error: 'AI workflow creation is available on the Pro and Elite plans',
            code: 'FEATURE_REQUIRED',
            feature: 'workflow_access',
            currentPlan: userPlan,
            requiredPlan: requiredPlan || 'pro',
            upgradeUrl: '/api/subscriptions/upgrade-preview',
          },
          { status: 403 }
        );
      }

      const body = await request.json() as { description?: string };
      const description = body.description?.trim();

      if (!description) {
        return NextResponse.json({ error: 'description is required' }, { status: 400 });
      }
      if (description.length > 2000) {
        return NextResponse.json({ error: 'description is too long (max 2000 characters)' }, { status: 400 });
      }

      // ── 2. Deduct 5 credits BEFORE generation (error if insufficient) ──
      const creditResult = await deductCredits({
        userId: user.id,
        action: 'workflow_ai_generate',
        cost: AI_WORKFLOW_COST,
        referenceId: `ai_workflow_${Date.now()}`,
      });

      if (!creditResult.success) {
        return NextResponse.json(
          {
            error: creditResult.error || `Insufficient credits. AI workflow generation costs ${AI_WORKFLOW_COST} credits.`,
            code: 'INSUFFICIENT_CREDITS',
            requiredCredits: AI_WORKFLOW_COST,
          },
          { status: 402 }
        );
      }

      // ── 3. Parse the description with Z-AI ───────────────────────
      try {
        // Personalize with the user's self-provided context (Settings → My
        // Context). Empty for users who never filled it in — no behaviour
        // change for them. Loaded AFTER the credit gate/deduction so this
        // can never be used to skip entitlement or billing checks.
        const { block: userContextBlock } = await loadPersonalContextForAi(user.id);
        const response = await executeAICompletion({
          messages: [
            { role: 'system', content: SYSTEM_PROMPT },
            {
              role: 'user',
              content: userContextBlock
                ? `${description}\n\n${userContextBlock}`
                : description,
            },
          ],
        }, user.id, 'workflow_ai_generate');
        if (!response.success) throw new Error(response.error || 'AI workflow generation failed');
        const content = response.content || '{}';
        let cleaned = content.trim();
        if (cleaned.startsWith('```')) {
          cleaned = cleaned.replace(/^```(?:json)?\n?/, '').replace(/\n?```$/, '');
        }
        const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
        const raw = JSON.parse(jsonMatch ? jsonMatch[0] : '{}') as Record<string, unknown>;
        const generated = normalizeGenerated(raw);

        if (!generated.steps.length) {
          throw new Error('No steps generated');
        }

        return NextResponse.json({
          success: true,
          generated,
          payload: buildWorkflowPayload(generated, 'draft'),
          creditsDeducted: AI_WORKFLOW_COST,
          newBalance: creditResult.newBalance,
        });
      } catch (aiErr) {
        // Generation failed after deduction → refund so the user is not charged for a failure
        console.error('[WorkflowAiGenerate] AI generation failed:', aiErr);
        try {
          const { refundCredits } = await import('@/lib/credit-service');
          await refundCredits({
            userId: user.id,
            amount: AI_WORKFLOW_COST,
            originalAction: 'workflow_ai_generate',
          });
        } catch (refundErr) {
          console.error('[WorkflowAiGenerate] Refund failed:', refundErr);
        }
        return NextResponse.json(
          { error: 'AI could not generate a workflow from that description. No credits were charged — please try rephrasing.' },
          { status: 502 }
        );
      }
    } catch (error) {
      console.error('[WorkflowAiGenerate] Error:', error);
      const message = error instanceof Error ? error.message : 'Failed to generate workflow';
      return NextResponse.json({ error: message }, { status: 500 });
    }
  });
}
