// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Autopilot Consumption Estimate (NEW-10, issue #253)
// ═══════════════════════════════════════════════════════════════════
//
// Pre-approval estimate of what ONE Autopilot run will consume, shown
// BEFORE the user approves/starts the run. Every number is computed
// from the SAME constants and the SAME formulas the runner enforces —
// nothing is invented here:
//
//   • discovery sizing ...... mirrors the runner's pre-flight
//     (src/lib/autopilot/runner.ts:397-398):
//       discoveryJobs = niches.length × countryJobGroups
//       planCredits   = discoveryJobs × AUTOPILOT_DISCOVERY_BATCH
//                       × CREDIT_COSTS.lead_discovery (enforced)
//   • execution fee ......... the flat WORKFLOW_EXECUTION_FEE_CREDITS,
//     charged ONCE per run when its ONE parent workflow execution is
//     created (runner.ts:661-695), auto-refunded when the execution
//     never starts (zero steps completed — runner.ts:736-739,
//     workflow-credits.ts refundNeverStartedWorkflowExecutionFee).
//   • sufficiency ........... the SAME checkCreditSufficiency calls the
//     runner's pre-flight performs (runner.ts:399, 412-415).
//   • balance ............... getCreditBalance from credit-service —
//     the same source src/lib/billing/credit-transparency.ts uses.
//
// HONESTY RULES (credit-transparency conventions):
//   - This is a PRE-RUN APPROXIMATION from the published cost tables;
//     actual consumption is charged per real action as the run executes.
//   - Provider-side AI spend is NOT knowable pre-run → reported
//     notAvailable with a reason. NEVER estimated.
// ═══════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';
import {
  CREDIT_COSTS as ENFORCED_CREDIT_COSTS,
  checkCreditSufficiency,
  getCreditBalance as serviceGetCreditBalance,
} from '@/lib/credit-service';
import {
  WORKFLOW_ACTION_CREDIT_COSTS,
  getWorkflowActionCost,
  type WorkflowActionType,
} from '@/lib/credit-costs';
import { WORKFLOW_EXECUTION_FEE_CREDITS } from '@/lib/workflow-credits';
import { AUTOPILOT_DISCOVERY_BATCH } from '@/lib/autopilot/constants';
import { MAX_COUNTRIES_PER_JOB } from '@/lib/lead-discovery/normalization';
import { runCountriesFromGeography } from '@/lib/autopilot/country-selection';
import { NO_AUTO_CHARGE_STATEMENT } from '@/lib/billing/plan-transitions';

// ── Public types ───────────────────────────────────────────────────

/** Who is asking for the estimate (route resolves auth; service scopes by userId). */
export interface AutopilotEstimateActor {
  userId: string;
  orgId?: string | null;
}

/** How the run to estimate is sized. */
export type AutopilotEstimateConfig =
  | {
      /** Estimate for a SAVED autopilot configuration — loaded scoped to
       * the actor exactly like the runner loads it (userId ownership). */
      source: 'saved';
      autopilotId: string;
    }
  | {
      /** Estimate for an explicit, not-yet-saved configuration (pre-config
       * preview). Shapes mirror what POST /api/autopilot receives. */
      source: 'explicit';
      niches: string[];
      geography: { country?: string; city?: string; countries?: string[] };
    };

export interface AutopilotEstimateLineItem {
  key: 'lead_discovery' | 'workflow_execution';
  label: string;
  min: number;
  expected: number;
  max: number;
  /** Human-readable formula, e.g. "2 niches × 2 country groups = 4 jobs × 20 leads × 1 credit". */
  formula: string;
  note: string;
  source: string;
}

export interface AutopilotConsumptionEstimate {
  ok: true;
  /** What sized this estimate (saved config id / explicit preview). */
  config: {
    source: 'saved' | 'explicit';
    autopilotId: string | null;
    autopilotName: string | null;
    niches: string[];
    /** Resolved run countries ([] = Worldwide — mirrors runCountriesFromGeography). */
    countries: string[];
    worldwide: boolean;
    /** Discovery jobs per niche (1 for Worldwide / ≤10 countries; ceil(n/10) beyond). */
    countryJobGroups: number;
    /** Total discovery jobs = niches × country groups (runner.ts:397). */
    discoveryJobs: number;
    /** Runner discovery batch size per job (AUTOPILOT_DISCOVERY_BATCH). */
    discoveryBatchPerJob: number;
    /** Linked workflow eligibility, mirroring the runner's pre-execution
     * check (runner.ts:382-389). Null when unknowable (explicit preview). */
    linkedWorkflow: {
      id: string | null;
      name: string | null;
      status: string | null;
      eligible: boolean | null;
      note: string;
    } | null;
  };
  lineItems: AutopilotEstimateLineItem[];
  /** Discovery-phase credits — the runner's own pre-flight formula. */
  discoveryCredits: {
    perLeadCost: number;
    maxLeads: number;
    /** The exact amount the runner's pre-flight requires for discovery
     * (jobs × batch × lead_discovery — runner.ts:398). */
    preflightRequired: number;
    min: number;
    expected: number;
    max: number;
    source: string;
  };
  /** Flat workflow execution fees — ONE parent execution per run at most. */
  executionFees: {
    feePerExecution: number;
    /** Executions are bounded and knowable upfront: 0 (no new eligible
     * leads → no execution) … 1 (the run's single parent execution). */
    executions: { min: number; expected: number; max: number };
    min: number;
    expected: number;
    max: number;
    source: string;
  };
  totalEstimate: { min: number; expected: number; max: number };
  /** Current balance — same source credit-transparency uses. */
  currentBalance: {
    total: number;
    monthly: number;
    rollover: number;
    addons: number;
    plan: string;
    source: string;
  };
  /** Mirrors the runner's pre-flight gates: balance must cover the
   * discovery plan credits AND one execution fee (runner.ts:399-420). */
  sufficient: boolean;
  /** The amount the runner's pre-flight requires before any work starts. */
  requiredForRunnerPreflight: number;
  /** Present only when insufficient (never negative, never hidden). */
  shortfall: number | null;
  /** Possible per-action workflow credits — the runner does NOT
   * pre-compute these; shown as a table, charged only when executed. */
  possibleWorkflowActionCosts: Array<{
    action: string;
    credits: number;
  }>;
  /** Provider-side AI spend is not knowable pre-run — never estimated. */
  aiProviderSpend: { notAvailable: true; reason: string; source: string };
  estimateNote: string;
  noAutoChargeStatement: string;
  sources: string[];
}

export type AutopilotEstimateResult =
  | AutopilotConsumptionEstimate
  | { ok: false; code: 'NOT_FOUND' | 'VALIDATION'; error: string };

// ── Mirrored sizing helpers (constants imported — zero magic numbers) ──

/** Mirror of the runner's parseJson tolerance (runner.ts:271-273). */
function parseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/**
 * Discovery jobs PER NICHE — mirror of the runner's countryJobGroups
 * (runner.ts:291-298): Worldwide → ONE job per niche with no country
 * constraint; a country selection fans out to
 * ceil(countries / MAX_COUNTRIES_PER_JOB) jobs. Only the group COUNT is
 * needed for sizing, so this returns the count.
 */
function countryJobGroupCount(countries: string[]): number {
  if (countries.length === 0) return 1; // Worldwide (runner.ts:292)
  return Math.ceil(countries.length / MAX_COUNTRIES_PER_JOB);
}

export const AUTOPILOT_ESTIMATE_NOTE =
  'This is a pre-run approximation computed from the published cost tables — the same constants the Autopilot runner enforces. ' +
  'Actual consumption is charged per real action as the run executes: discovery credits are deducted only for leads actually imported, ' +
  'and the flat execution fee is charged only when the run\'s workflow execution is accepted. There are no automatic top-ups and no hidden charges — ' +
  'an insufficient balance is refused honestly before work starts. A workflow execution that never starts (zero steps completed) ' +
  'automatically refunds its flat fee; credits already spent on imported discovery leads are kept. ' +
  NO_AUTO_CHARGE_STATEMENT;

const PROVIDER_SPEND_NOT_AVAILABLE_REASON =
  'Provider-side AI spend for a run is not knowable before the run executes — no amount is shown and none is estimated.';

// ── Estimate computation ───────────────────────────────────────────

/**
 * Compute the pre-approval consumption estimate for ONE Autopilot run.
 *
 * Sizing inputs mirror the runner exactly (runner.ts:348-398): niches
 * and geography (either loaded from the saved, user-scoped
 * AutopilotWorkflow row or given explicitly), resolved through
 * runCountriesFromGeography + the country fan-out, then
 *
 *   discoveryCredits = jobs × AUTOPILOT_DISCOVERY_BATCH × CREDIT_COSTS.lead_discovery
 *
 * — the SAME formula the runner's pre-flight sufficiency check uses.
 * Sufficiency reuses the SAME checkCreditSufficiency calls the runner
 * performs. Nothing here bypasses or replaces a gate.
 */
export async function getAutopilotConsumptionEstimate(params: {
  actor: AutopilotEstimateActor;
  autopilotConfig: AutopilotEstimateConfig;
}): Promise<AutopilotEstimateResult> {
  const { actor, autopilotConfig } = params;

  // ── 1. Resolve niches + geography (the runner's real sizing inputs) ──
  let niches: string[];
  let geography: { country?: string; city?: string; countries?: string[] };
  let autopilotId: string | null = null;
  let autopilotName: string | null = null;
  let linkedWorkflow: AutopilotConsumptionEstimate['config']['linkedWorkflow'] = null;

  if (autopilotConfig.source === 'saved') {
    // Scoped exactly like runAutopilot loads the row (runner.ts:917-919):
    // id + userId — a foreign user's autopilot is indistinguishable
    // from a missing one.
    const row = await db.autopilotWorkflow.findFirst({
      where: { id: autopilotConfig.autopilotId, userId: actor.userId },
      select: { id: true, name: true, niches: true, geography: true, workflowId: true },
    });
    if (!row) {
      return { ok: false, code: 'NOT_FOUND', error: 'Autopilot not found for this account' };
    }
    autopilotId = row.id;
    autopilotName = row.name;
    // Same tolerant parsing the runner applies at run start (runner.ts:348-349).
    niches = parseJson<string[]>(row.niches, []);
    geography = parseJson<{ country?: string; city?: string; countries?: string[] }>(
      row.geography,
      {}
    );

    // Mirror the runner's linked-workflow pre-flight check (runner.ts:382-389):
    // must exist, belong to the user, and be active — a run against a
    // missing/inactive workflow never starts, so the estimate says so.
    const workflow = await db.workflowDefinition.findFirst({
      where: { id: row.workflowId, userId: actor.userId },
      select: { id: true, name: true, status: true },
    });
    linkedWorkflow = workflow
      ? {
          id: workflow.id,
          name: workflow.name,
          status: workflow.status,
          eligible: workflow.status === 'active',
          note:
            workflow.status === 'active'
              ? `The runner will execute workflow "${workflow.name}".`
              : `Linked workflow "${workflow.name}" is ${workflow.status} — the runner refuses to start until it is active.`,
        }
      : {
          id: null,
          name: null,
          status: null,
          eligible: false,
          note: 'Linked workflow is no longer available — the runner refuses to start until a valid workflow is linked.',
        };
  } else {
    niches = autopilotConfig.niches;
    geography = autopilotConfig.geography;
  }

  if (!Array.isArray(niches) || niches.length === 0) {
    return {
      ok: false,
      code: 'VALIDATION',
      error: 'At least one niche is required to size a run',
    };
  }

  // ── 2. Mirror the runner's discovery sizing (runner.ts:348-398) ──
  const runCountries = runCountriesFromGeography(geography);
  const worldwide = runCountries.length === 0;
  const groupsPerNiche = countryJobGroupCount(runCountries);
  const discoveryJobs = niches.length * groupsPerNiche;
  const perLeadCost = ENFORCED_CREDIT_COSTS.lead_discovery;
  const maxLeads = discoveryJobs * AUTOPILOT_DISCOVERY_BATCH;
  // THE runner formula (runner.ts:398) — same constants, same order.
  const preflightRequired = discoveryJobs * AUTOPILOT_DISCOVERY_BATCH * perLeadCost;

  const discoveryMin = 0; // every job may find only duplicates → 0 imports
  const discoveryMax = preflightRequired; // full batches (the run's sizing)

  // ── 3. Execution fee: ONE parent execution per run at most ──
  // runner.ts:661-695 — the fee is charged once, and ONLY when the run
  // created its parent execution (which requires ≥1 new eligible lead).
  const executions = { min: 0, expected: 1, max: 1 };
  const feeMin = executions.min * WORKFLOW_EXECUTION_FEE_CREDITS;
  const feeExpected = executions.expected * WORKFLOW_EXECUTION_FEE_CREDITS;
  const feeMax = executions.max * WORKFLOW_EXECUTION_FEE_CREDITS;

  // ── 4. Balance + sufficiency — the SAME checks the runner pre-flights ──
  const [balance, discoveryCheck, feeCheck] = await Promise.all([
    serviceGetCreditBalance(actor.userId),
    checkCreditSufficiency(actor.userId, preflightRequired),
    checkCreditSufficiency(actor.userId, WORKFLOW_EXECUTION_FEE_CREDITS),
  ]);
  const sufficient = discoveryCheck.sufficient && feeCheck.sufficient;
  const shortfall = sufficient
    ? null
    : Math.max(
        discoveryCheck.sufficient ? 0 : discoveryCheck.shortfall,
        feeCheck.sufficient ? 0 : feeCheck.shortfall
      );
  const requiredForRunnerPreflight = Math.max(preflightRequired, WORKFLOW_EXECUTION_FEE_CREDITS);

  // ── 5. Line items ──
  const discoveryFormula =
    `${niches.length} niche${niches.length === 1 ? '' : 's'} × ` +
    `${groupsPerNiche} country group${groupsPerNiche === 1 ? '' : 's'} = ${discoveryJobs} job` +
    `${discoveryJobs === 1 ? '' : 's'} × ${AUTOPILOT_DISCOVERY_BATCH} leads × ${perLeadCost} credit${perLeadCost === 1 ? '' : 's'} per lead`;
  const feeFormula =
    `${WORKFLOW_EXECUTION_FEE_CREDITS} credits × ${executions.expected} parent execution (max ${executions.max} per run)`;

  const lineItems: AutopilotEstimateLineItem[] = [
    {
      key: 'lead_discovery',
      label: 'Lead discovery',
      min: discoveryMin,
      expected: discoveryMax,
      max: discoveryMax,
      formula: discoveryFormula,
      note: 'Charged per lead actually imported (duplicates import for free). The runner\'s pre-flight requires the full-batch amount upfront.',
      source: 'runner.ts pre-flight formula (src/lib/autopilot/runner.ts:397-398) · credit-service CREDIT_COSTS.lead_discovery',
    },
    {
      key: 'workflow_execution',
      label: 'Workflow execution fee (flat)',
      min: feeMin,
      expected: feeExpected,
      max: feeMax,
      formula: feeFormula,
      note: 'Charged once when the run\'s ONE parent workflow execution is created. An execution that never starts (zero steps completed) auto-refunds the fee.',
      source: 'src/lib/workflow-credits.ts WORKFLOW_EXECUTION_FEE_CREDITS (charged via chargeWorkflowExecutionFee)',
    },
  ];

  // ── 6. Possible per-action workflow credits (NOT pre-computed by the
  // runner — informational line-item table from the published costs,
  // charged only when an action actually executes). ──
  const possibleWorkflowActionCosts = (Object.keys(WORKFLOW_ACTION_CREDIT_COSTS) as WorkflowActionType[])
    .map((action) => ({ action, credits: getWorkflowActionCost(action) }))
    .sort((a, b) => b.credits - a.credits || a.action.localeCompare(b.action));

  return {
    ok: true,
    config: {
      source: autopilotConfig.source,
      autopilotId,
      autopilotName,
      niches,
      countries: runCountries,
      worldwide,
      countryJobGroups: groupsPerNiche,
      discoveryJobs,
      discoveryBatchPerJob: AUTOPILOT_DISCOVERY_BATCH,
      linkedWorkflow,
    },
    lineItems,
    discoveryCredits: {
      perLeadCost,
      maxLeads,
      preflightRequired,
      min: discoveryMin,
      expected: discoveryMax,
      max: discoveryMax,
      source: 'src/lib/autopilot/constants.ts AUTOPILOT_DISCOVERY_BATCH × credit-service CREDIT_COSTS.lead_discovery (runner pre-flight formula)',
    },
    executionFees: {
      feePerExecution: WORKFLOW_EXECUTION_FEE_CREDITS,
      executions,
      min: feeMin,
      expected: feeExpected,
      max: feeMax,
      source: 'src/lib/workflow-credits.ts WORKFLOW_EXECUTION_FEE_CREDITS (flat fee per accepted run)',
    },
    totalEstimate: {
      min: discoveryMin + feeMin,
      expected: discoveryMax + feeExpected,
      max: discoveryMax + feeMax,
    },
    currentBalance: {
      total: balance.total,
      monthly: balance.monthly,
      rollover: balance.rollover,
      addons: balance.addons,
      plan: balance.plan,
      source: 'src/lib/credit-service.ts getCreditBalance (the same source billing/credit-transparency.ts uses)',
    },
    sufficient,
    requiredForRunnerPreflight,
    shortfall,
    possibleWorkflowActionCosts,
    aiProviderSpend: {
      notAvailable: true,
      reason: PROVIDER_SPEND_NOT_AVAILABLE_REASON,
      source: 'Pre-run estimate — no provider-side usage exists before execution',
    },
    estimateNote: AUTOPILOT_ESTIMATE_NOTE,
    noAutoChargeStatement: NO_AUTO_CHARGE_STATEMENT,
    sources: [
      'src/lib/autopilot/runner.ts:397-398 (discovery sizing: niches × country groups × AUTOPILOT_DISCOVERY_BATCH × lead_discovery)',
      'src/lib/autopilot/runner.ts:291-298 (country fan-out: Worldwide → 1 group; ceil(countries / MAX_COUNTRIES_PER_JOB))',
      'src/lib/autopilot/runner.ts:399,412-415 (pre-flight sufficiency checks mirrored via checkCreditSufficiency)',
      'src/lib/autopilot/runner.ts:661-695 (ONE parent execution per run; fee charged once)',
      'src/lib/workflow-credits.ts (flat execution fee; never-started auto-refund)',
      'src/lib/credit-costs.ts (possible per-action workflow costs — informational, charged only when executed)',
    ],
  };
}
