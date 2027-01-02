// POST /api/agents/[id]/run — manually trigger an agent run
// The runtime is the bounded reasoning loop in src/lib/ai/agent-runtime.ts.
import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { runAgent } from '@/lib/ai/agent-runtime';
import { executeAgentGraph, type AgentTask } from '@/lib/ai/agent-orchestrator';
import type { OrchestrationMode } from '@/lib/ai/orchestrator';
import { randomUUID } from 'crypto';
import { db } from '@/lib/db';

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return withAuth(request, async (user) => {
    const { id } = await params;
    let body: Record<string, unknown> = {};
    try {
      const parsed: unknown = await request.json();
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return NextResponse.json({ error: 'Request body must be a JSON object' }, { status: 400 });
      }
      body = parsed as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }

    // Explicit graph mode exposes bounded multi-agent execution through the
    // authenticated product API. Task definitions are treated as untrusted input.
    if (body.mode === 'graph') {
      const parentAgent = await db.agent.findFirst({ where: { id, userId: user.id, status: 'active' }, select: { id: true } });
      if (!parentAgent) {
        return NextResponse.json({ error: 'Agent not found, inactive, or not owned by caller' }, { status: 404 });
      }
      const supportedProviders = ['z-ai', 'openai', 'anthropic', 'openrouter', 'gemini', 'deepseek', 'local'];
      if (body.synthesizerProvider !== undefined &&
          (typeof body.synthesizerProvider !== 'string' || !supportedProviders.includes(body.synthesizerProvider))) {
        return NextResponse.json({ error: 'Invalid synthesizerProvider' }, { status: 400 });
      }
      const rawTasks = body.tasks;
      if (!Array.isArray(rawTasks) || rawTasks.length < 1 || rawTasks.length > 8) {
        return NextResponse.json({ error: 'Graph mode requires between 1 and 8 tasks' }, { status: 400 });
      }
      const allowedModes: OrchestrationMode[] = ['SINGLE', 'SEQUENTIAL', 'PARALLEL', 'FALLBACK'];
      const tasks: AgentTask[] = [];
      const taskIds = new Set<string>();
      let totalPromptChars = 0;
      for (const [index, raw] of rawTasks.entries()) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          return NextResponse.json({ error: `Task ${index} must be an object` }, { status: 400 });
        }
        const task = raw as Record<string, unknown>;
        if (typeof task.id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(task.id) ||
            typeof task.name !== 'string' || task.name.length < 1 || task.name.length > 100 ||
            typeof task.role !== 'string' || task.role.length < 1 || task.role.length > 80 ||
            typeof task.basePrompt !== 'string' || task.basePrompt.length < 1 || task.basePrompt.length > 12000 ||
            !allowedModes.includes(task.modelStrategy as OrchestrationMode) ||
            !Array.isArray(task.models) || task.models.length < 1 || task.models.length > 4) {
          return NextResponse.json({ error: `Task ${index} has invalid required fields` }, { status: 400 });
        }
        const models = task.models.map((model) => {
          if (!model || typeof model !== 'object' || Array.isArray(model)) return null;
          const m = model as Record<string, unknown>;
          if (typeof m.provider !== 'string' || !supportedProviders.includes(m.provider) ||
              (m.model !== undefined && (typeof m.model !== 'string' || m.model.length > 160)) ||
              (m.role !== undefined && (typeof m.role !== 'string' || m.role.length > 80))) return null;
          return { provider: m.provider, model: m.model as string | undefined, role: m.role as string | undefined };
        });
        if (models.some((model) => model === null)) {
          return NextResponse.json({ error: `Task ${index} contains an invalid provider/model slot` }, { status: 400 });
        }
        if (taskIds.has(task.id as string)) {
          return NextResponse.json({ error: `Duplicate task id: ${String(task.id)}` }, { status: 400 });
        }
        taskIds.add(task.id as string);
        totalPromptChars += (task.basePrompt as string).length;
        if (totalPromptChars > 24000) {
          return NextResponse.json({ error: 'Combined graph prompts exceed the 24,000-character limit' }, { status: 413 });
        }
        const dependsOn = task.dependsOn === undefined ? [] : task.dependsOn;
        if (!Array.isArray(dependsOn) || dependsOn.length > 8 || dependsOn.some((dep) => typeof dep !== 'string')) {
          return NextResponse.json({ error: `Task ${index} has invalid dependencies` }, { status: 400 });
        }
        tasks.push({
          id: task.id,
          name: task.name,
          role: task.role,
          basePrompt: task.basePrompt,
          modelStrategy: task.modelStrategy as OrchestrationMode,
          models: models as AgentTask['models'],
          dependsOn: dependsOn as string[],
          concurrencyLimit: typeof task.concurrencyLimit === 'number'
            ? Math.max(1, Math.min(4, Math.floor(task.concurrencyLimit)))
            : undefined,
        });
      }
      for (const task of tasks) {
        const unknownDependency = (task.dependsOn ?? []).find((dependency) => !taskIds.has(dependency));
        if (unknownDependency) {
          return NextResponse.json({ error: `Task ${task.id} depends on unknown task ${unknownDependency}` }, { status: 400 });
        }
      }

      let executionId: string = randomUUID();
      if (typeof body.executionId === 'string') {
        const ownedExecution = await db.workflowExecution.findFirst({
          where: { id: body.executionId, userId: user.id },
          select: { id: true },
        });
        if (!ownedExecution) {
          return NextResponse.json({ error: 'Workflow execution not found or not owned by caller' }, { status: 404 });
        }
        executionId = ownedExecution.id;
      }

      let leadId: string | null = null;
      if (typeof body.leadId === 'string') {
        const ownedLead = await db.lead.findFirst({
          where: { id: body.leadId, userId: user.id },
          select: { id: true },
        });
        if (!ownedLead) {
          return NextResponse.json({ error: 'Lead not found or not owned by caller' }, { status: 404 });
        }
        leadId = ownedLead.id;
      }

      if (body.synthesizerModel !== undefined &&
          (typeof body.synthesizerModel !== 'string' || body.synthesizerModel.length > 160)) {
        return NextResponse.json({ error: 'Invalid synthesizerModel' }, { status: 400 });
      }

      const result = await executeAgentGraph(tasks, {
        parent: {
          executionId,
          // Standalone graph runs are not attached to arbitrary caller-supplied run IDs.
          runId: undefined,
          leadId,
          stepName: 'manual-agent-graph',
          userId: user.id,
          actionType: 'agent:graph',
        },
        correlationId: typeof body.correlationId === 'string' ? body.correlationId.slice(0, 128) : undefined,
        synthesize: body.synthesize !== false,
        synthesizerProvider: typeof body.synthesizerProvider === 'string' ? body.synthesizerProvider : undefined,
        synthesizerModel: typeof body.synthesizerModel === 'string' ? body.synthesizerModel : undefined,
        agentConcurrency: typeof body.agentConcurrency === 'number'
          ? Math.max(1, Math.min(4, Math.floor(body.agentConcurrency)))
          : undefined,
      });
      return NextResponse.json({ graph: result }, { status: result.success ? 200 : 207 });
    }

    // Run the agent. This blocks until completion (or pause/timeout).
    // For long-running agents, the caller should set isCancelled appropriately.
    const result = await runAgent({
      agentId: id,
      userId: user.id,
      triggerSource: 'manual',
      initialPrompt: body.initialPrompt as string | undefined,
      executionId: body.executionId as string | undefined,
      runId: body.runId as string | undefined,
      leadId: body.leadId as string | undefined,
    });

    return NextResponse.json({ run: result });
  });
}
