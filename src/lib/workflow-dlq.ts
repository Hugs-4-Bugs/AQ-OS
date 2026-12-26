// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Workflow Dead Letter Queue
// DLQ listing, retry, and purge operations
// Only imported by DLQ routes
// ═══════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';
import { auditLog } from '@/lib/workflow-utils';

// NOTE: processExecution is NOT imported here to avoid pulling the heavy
// executor module into routes that only need DLQ listing/purge.
// The retry route must import processExecution from workflow-executor directly
// and call it after retryDeadLetter().

/** List dead letter executions */
export async function listDeadLetter(
  userId: string,
  filters?: { page?: number; limit?: number }
) {
  const page = filters?.page || 1;
  const limit = filters?.limit || 20;
  const skip = (page - 1) * limit;

  const where = {
    isDeadLetter: true,
    workflow: { userId },
  };

  const [executions, total] = await Promise.all([
    db.workflowExecution.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip,
      take: limit,
    }),
    db.workflowExecution.count({ where }),
  ]);

  return { executions, total, page, limit };
}

/** Retry a dead letter execution */
export async function retryDeadLetter(executionId: string, userId: string) {
  // The owner predicate is part of the read and the state transition.
  const execution = await db.workflowExecution.findFirst({
    where: { id: executionId, isDeadLetter: true, workflow: { userId } },
    select: {
      id: true,
      status: true,
      retryCount: true,
      workflowId: true,
    },
  });

  if (!execution) throw new Error('Execution not found');

  await db.$transaction(async (tx) => {
    const changed = await tx.workflowExecution.updateMany({
      where: {
        id: executionId,
        isDeadLetter: true,
        status: execution.status,
        workflow: { userId },
      },
      data: {
        // 'failed' is the state accepted by the main engine retryExecution.
        status: 'failed',
        isDeadLetter: false,
        deadLetterReason: null,
        currentStep: 0,
        error: null,
        retryCount: execution.retryCount + 1,
        lastRetryAt: new Date(),
      },
    });
    if (changed.count !== 1) {
      throw new Error('Execution not found or no longer in dead letter queue');
    }

    await tx.workflowLog.deleteMany({
      where: {
        executionId,
        execution: { workflow: { userId } },
      },
    });
  });

  await auditLog(userId, 'workflow_retried', execution.workflowId, {
    executionId,
    fromDeadLetter: true,
  });

  return { id: executionId, status: 'failed' };
}

/** Purge all dead letter executions for a user */
export async function purgeDeadLetter(userId: string) {
  const purged = await db.$transaction(async (tx) => {
    const deadExecutions = await tx.workflowExecution.findMany({
      where: { isDeadLetter: true, workflow: { userId } },
      select: { id: true },
    });
    const deadIds = deadExecutions.map((execution) => execution.id);
    if (deadIds.length === 0) return 0;

    await tx.workflowLog.deleteMany({
      where: {
        executionId: { in: deadIds },
        execution: { workflow: { userId } },
      },
    });
    const deleted = await tx.workflowExecution.deleteMany({
      where: {
        id: { in: deadIds },
        isDeadLetter: true,
        workflow: { userId },
      },
    });
    return deleted.count;
  });

  await auditLog(userId, 'workflow_dead_letter_purged', 'dead_letter', {
    count: purged,
  });

  return { purged };
}

userId: string) {
  const userWorkflows = await db.workflowDefinition.findMany({
    where: { userId },
    select: { id: true },
  });
  const userWorkflowIds = userWorkflows.map((w) => w.id);

  // Delete step logs first (cascade)
  const deadExecutions = await db.workflowExecution.findMany({
    where: {
      isDeadLetter: true,
      workflowId: { in: userWorkflowIds },
    },
    select: { id: true },
  });

  const deadIds = deadExecutions.map((e) => e.id);

  if (deadIds.length > 0) {
    await db.workflowLog.deleteMany({
      where: { executionId: { in: deadIds } },
    });
    await db.workflowExecution.deleteMany({
      where: { id: { in: deadIds } },
    });
  }

  await auditLog(userId, 'workflow_dead_letter_purged', 'dead_letter', {
    count: deadIds.length,
  });

  return { purged: deadIds.length };
}
