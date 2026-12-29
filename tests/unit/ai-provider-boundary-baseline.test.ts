/**
 * Transitional AI provider-boundary guard.
 *
 * The canonical Z-AI adapter is allowed to speak directly to its SDK.
 * Known legacy direct chat-completion callsites elsewhere remain a migration
 * baseline, not approved architecture. This test prevents the baseline from
 * silently expanding while the callsites are moved behind the central
 * provider abstraction.
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const REPOSITORY_ROOT = process.cwd();
const SOURCE_ROOT = path.join(REPOSITORY_ROOT, 'src');

// Keep aligned with ACQUISITIONOS_CURRENT_STATE.md and the Phase 2 ledger.
const REVIEWED_DIRECT_COMPLETION_BASELINE: Record<string, number> = {
  'src/app/api/autonomous/campaign/parse/route.ts': 1,
  'src/app/api/calendar/ai-book/route.ts': 1,
  'src/app/api/discovery/parse-intent/route.ts': 1,
  'src/app/api/leads/[id]/analyze-website/route.ts': 1,
  'src/app/api/leads/[id]/analyze/route.ts': 1,
  'src/app/api/leads/[id]/deals/route.ts': 1,
  'src/app/api/leads/[id]/explain-scores/route.ts': 1,
  'src/app/api/leads/[id]/outreach/route.ts': 2,
  'src/app/api/leads/discover/suggestions/route.ts': 1,
  'src/app/api/sales-assistant/route.ts': 2,
  'src/app/api/workflows/ai-generate/route.ts': 1,
  'src/lib/ai/ai-provider.ts': 1, // canonical Z-AI adapter, not a bypass
  'src/lib/ai/meeting-assistant.ts': 1,
  'src/lib/autonomous-outreach-engine.ts': 3,
  'src/lib/autonomous-outreach.ts': 1,
  'src/lib/calendar/calendar-service.ts': 1,
  'src/lib/competitor-intelligence-service.ts': 12,
  'src/lib/gap-analysis-service.ts': 1,
  'src/lib/lead-discovery-service.ts': 3,
  'src/lib/lead-enrichment-service.ts': 1,
  'src/lib/reply-intelligence.ts': 2,
  'src/lib/screenshot-service.ts': 1,
  'src/lib/vector-search-service.ts': 1,
  'src/lib/workflow-executor.ts': 2,
};

function collectTypeScriptFiles(directory: string, results: string[] = []): string[] {
  for (const entry of readdirSync(directory)) {
    const absolutePath = path.join(directory, entry);
    const stats = statSync(absolutePath);

    if (stats.isDirectory()) {
      if (entry === 'node_modules' || entry === '.next' || entry === 'generated') continue;
      collectTypeScriptFiles(absolutePath, results);
      continue;
    }

    if (/\.tsx?$/.test(entry) && !entry.endsWith('.d.ts')) results.push(absolutePath);
  }
  return results;
}

function isPropertyAccessNamed(node: ts.Expression, name: string): node is ts.PropertyAccessExpression {
  return ts.isPropertyAccessExpression(node) && node.name.text === name;
}

function isChatCompletionCreate(node: ts.CallExpression): boolean {
  if (!isPropertyAccessNamed(node.expression, 'create')) return false;
  const completions = node.expression.expression;
  if (!isPropertyAccessNamed(completions, 'completions')) return false;
  return isPropertyAccessNamed(completions.expression, 'chat');
}

function scanDirectChatCompletions(): Record<string, number> {
  const counts = new Map<string, number>();

  for (const absolutePath of collectTypeScriptFiles(SOURCE_ROOT)) {
    const extension = path.extname(absolutePath);
    const scriptKind = extension === '.tsx' ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const source = ts.createSourceFile(
      absolutePath,
      readFileSync(absolutePath, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
      scriptKind
    );
    const relativePath = path.relative(REPOSITORY_ROOT, absolutePath).split(path.sep).join('/');

    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && isChatCompletionCreate(node)) {
        counts.set(relativePath, (counts.get(relativePath) || 0) + 1);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }

  return Object.fromEntries([...counts.entries()].sort(([a], [b]) => a.localeCompare(b)));
}

describe('AI provider execution boundary', () => {
  it('does not silently expand the reviewed direct chat-completion exception baseline', () => {
    expect(scanDirectChatCompletions()).toEqual(REVIEWED_DIRECT_COMPLETION_BASELINE);
  });
});
