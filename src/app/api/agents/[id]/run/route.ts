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
    try { body = await request.json(); }
    catch { /* allow empty body */ }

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
      const result = await executeAgentGraph(tasks, {
        parent: {
          executionId: typeof body.executionId === 'string' ? body.executionId : randomUUID(),
          runId: typeof body.runId === 'string' ? body.runId : undefined,
          leadId: typeof body.leadId === 'string' ? body.leadId : null,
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
