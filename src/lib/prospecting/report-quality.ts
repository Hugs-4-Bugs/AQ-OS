// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Opportunity Report Quality (Mandate §12)
//
// Evidence-quality boundary for the opportunity strategy report
// (STEP 3b "How We Can Help"). The strategy engine already enforces
// observed/inferred discipline at GENERATION time; this module
// post-processes the (research, gaps, strategy) triple into the
// report structure the mandate requires, where every statement is
// separated into exactly one of:
//
//   1. verifiedFacts            — measured by our own deterministic
//                                 website checks (website-scorer)
//   2. sourceDerivedObservations — observed[] claims, each carrying its
//                                 source attribution (fetched page /
//                                 web search / measured check)
//   3. aiInferences             — inferred[] conclusions + expectedImpact
//                                 (AI reasoning, never measured facts)
//   4. recommendations          — prioritization, angles, service
//                                 mapping (advice, not facts)
//   5. unknowns                 — fields the pipeline could not
//                                 determine ("unknown", missing
//                                 decision-maker, failed sources)
//
// Plus:
//   - unsupported-claim detection (guaranteed-outcome language,
//     invented percentages, quantified claims with no measured source,
//     offers outside the user's real offer list, invented decision
//     makers) — each flagged with a reason and a severity
//   - data freshness (which sources were actually measured, when, and
//     what failed)
//   - failed-source safety (a failed website fetch or web search is
//     recorded as a failed source — never silently treated as
//     "verified absent")
//   - traceability (every section entry carries its source)
//   - a quality verdict + disclosure, persisted with the report
//
// HONESTY CONTRACT: this module never invents, pads, or upgrades
// evidence. It only CLASSIFIES what the measured research and the
// strategy engine produced, and flags what cannot be supported.
// ═══════════════════════════════════════════════════════════════════

import type {
  LeadOpportunity,
  OutreachAngles,
  PipelineGaps,
  PipelineMatch,
  PipelineResearch,
  PipelineStrategy,
  Qualification,
} from './types';

// ── Types ───────────────────────────────────────────────────────────

export interface VerifiedFact {
  statement: string;
  source: string;
  measuredAt: string | null;
}

export interface SourceDerivedObservation {
  statement: string;
  source: string;
  url?: string;
}

export interface AiInference {
  statement: string;
  derivedFrom: string;
}

export interface Recommendation {
  statement: string;
  kind: 'prioritization' | 'angle' | 'service_mapping' | 'qualification';
  basis: string;
}

export interface UnknownEntry {
  field: string;
  note: string;
}

export interface UnsupportedClaim {
  statement: string;
  reason: string;
  severity: 'warning' | 'blocking';
}

export interface ReportDataFreshness {
  /** Which sources were actually measured for this report. */
  sources: Array<{ kind: string; status: 'measured' | 'used' | 'failed' | 'absent'; detail: string }>;
  /** When the measured research data was captured (if recorded). */
  measuredAt: string | null;
  /** When this quality assessment was generated. */
  assessedAt: string;
  /** Honest freshness note. */
  note: string;
}

export type QualityVerdict = 'evidence_supported' | 'partial' | 'insufficient';

export interface OpportunityReportQuality {
  /** ISO timestamp of this assessment (regenerated with every run). */
  assessedAt: string;
  dataFreshness: ReportDataFreshness;
  sections: {
    verifiedFacts: VerifiedFact[];
    sourceDerivedObservations: SourceDerivedObservation[];
    aiInferences: AiInference[];
    recommendations: Recommendation[];
    unknowns: UnknownEntry[];
  };
  unsupportedClaims: UnsupportedClaim[];
  qualityVerdict: QualityVerdict;
  disclosure: string;
}

export const REPORT_QUALITY_DISCLOSURE =
  'This opportunity report separates measured facts, source-derived observations, and AI inferences. ' +
  'Business outcomes are never guaranteed — impact statements are logical connections, not predictions. ' +
  'Statements flagged as unsupported must be verified before use in outreach.';

// ── Unsupported-claim detection ─────────────────────────────────────

const GUARANTEE_LANGUAGE_RE =
  /\b(guarantee[sd]?|guaranteed|will (increase|generate|deliver|boost|save|grow)|risk[- ]free|assured)\b/i;
const PERCENTAGE_RE = /\b\d{1,3}(\.\d+)?\s*%/;
const CURRENCY_RE = /([$€£₹]\s?\d|\b\d+\s?(usd|eur|gbp|inr)\b)/i;
const KNOWN_SOURCE_HINT_RE =
  /(measured|fetched|website|site audit|web search|found on|homepage|on (their|the) (site|page))/i;

function clampStatement(value: string, max = 300): string {
  const trimmed = value.trim();
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max - 1)}…`;
}

/**
 * Detect unsupported claims in one opportunity. Returns flags, never
 * mutates the opportunity. Rules (each independently justified):
 *   - guaranteed-outcome language → blocking (the strategy prompt
 *     forbids it; a violation must never reach outreach silently)
 *   - invented percentages in impact statements → blocking
 *   - quantified currency claims with no measured source → blocking
 *   - observed[] entries that cite no source hint and no measured
 *     basis → warning (possible AI-invented "observation")
 *   - inference-only opportunities (no observed facts at all) →
 *     warning (fine for analysis, must be labeled)
 *   - an offer outside the user's real offer list → warning
 */
export function detectUnsupportedOpportunityClaims(
  opportunity: LeadOpportunity,
  offerLabels: ReadonlySet<string>
): UnsupportedClaim[] {
  const flags: UnsupportedClaim[] = [];

  const impactStatements = [opportunity.expectedImpact.join('; ')].filter((s) => s.length > 0);
  for (const impact of impactStatements) {
    if (GUARANTEE_LANGUAGE_RE.test(impact)) {
      flags.push({
        statement: clampStatement(impact),
        reason: 'Guaranteed-outcome language in an impact statement — outcomes cannot be guaranteed; this must be reworded before outreach.',
        severity: 'blocking',
      });
    }
    if (PERCENTAGE_RE.test(impact)) {
      flags.push({
        statement: clampStatement(impact),
        reason: 'Quantified percentage in an impact statement with no measured source — percentages are invented unless measured.',
        severity: 'blocking',
      });
    }
    if (CURRENCY_RE.test(impact)) {
      flags.push({
        statement: clampStatement(impact),
        reason: 'Currency-quantified impact with no measured source — money amounts must come from the company, not the model.',
        severity: 'blocking',
      });
    }
  }

  if (opportunity.observed.length === 0 && opportunity.inferred.length > 0) {
    flags.push({
      statement: clampStatement(opportunity.title),
      reason: 'Inference-only opportunity — no observed facts support it; label it as inference, not fact, in any outreach.',
      severity: 'warning',
    });
  }

  if (
    opportunity.relevantService !== 'none' &&
    offerLabels.size > 0 &&
    !offerLabels.has(opportunity.relevantService)
  ) {
    flags.push({
      statement: clampStatement(opportunity.relevantService),
      reason: 'Referenced service is not in the user\u2019s configured offer list.',
      severity: 'warning',
    });
  }

  return flags;
}

/** True when a statement carries its own source hint ("measured…",
 *  "found on their site…") or is backed by a recorded research
 *  evidence entry. Used to flag AI-invented "observations". */
export function statementCitesASource(
  statement: string,
  recordedClaims: ReadonlyArray<{ claim: string }>
): boolean {
  if (KNOWN_SOURCE_HINT_RE.test(statement)) return true;
  const normalized = statement.toLowerCase();
  return recordedClaims.some((e) => normalized.includes(e.claim.toLowerCase().slice(0, 30)));
}

// ── Freshness ───────────────────────────────────────────────────────

function buildDataFreshness(research: PipelineResearch, assessedAt: string): ReportDataFreshness {
  const sources: ReportDataFreshness['sources'] = [];
  if (research.dataSources.websiteFetched) {
    sources.push({
      kind: 'company_website',
      status: 'measured',
      detail: `${research.dataSources.pagesFetched.length} page(s) fetched and scored${
        research.dataSources.websiteScore !== null ? ` (website score ${research.dataSources.websiteScore}/100)` : ''
      }.`,
    });
  } else {
    sources.push({
      kind: 'company_website',
      status: research.dataSources.websiteScore === 0 ? 'absent' : 'failed',
      detail:
        research.dataSources.websiteScore === 0
          ? 'No website on record — nothing measured.'
          : 'Website fetch/scoring did not succeed — the site was NOT verified absent; nothing about it was measured.',
    });
  }
  sources.push({
    kind: 'web_search',
    status: research.dataSources.webSearchUsed ? 'used' : 'failed',
    detail: research.dataSources.webSearchUsed
      ? 'Public web-search snippets were gathered.'
      : 'Web search returned no usable results — absence of search data is not evidence of absence.',
  });

  const measuredAt = (research as { capturedAt?: string }).capturedAt ?? null;
  return {
    sources,
    measuredAt,
    assessedAt,
    note: measuredAt
      ? `Research data captured ${measuredAt}; re-run the pipeline to refresh before relying on time-sensitive claims.`
      : 'Research data carry no capture timestamp (pre-dates timestamping) — re-run the pipeline to refresh before relying on time-sensitive claims.',
  };
}

// ── Main builder ────────────────────────────────────────────────────

export interface ReportQualityInput {
  research: PipelineResearch;
  gaps: PipelineGaps;
  strategy: PipelineStrategy;
  /** The user's real offer labels (service references must come from here). */
  offerLabels?: ReadonlySet<string>;
  /** Lead contact hints — a decision-maker outside these is invented. */
  contactHints?: { ownerName?: string | null; bestContactPersonHint?: string | null };
}

/**
 * Build the mandated report-quality structure from a generated
 * strategy. Pure function — no DB, no network, no AI.
 */
export function buildOpportunityReportQuality(input: ReportQualityInput): OpportunityReportQuality {
  const { research, gaps, strategy } = input;
  const assessedAt = new Date().toISOString();
  const offerLabels = input.offerLabels ?? new Set<string>();
  // Filled while classifying (unbacked observations are flagged after
  // the full classification pass completes).
  const unsupportedClaimsPlaceholder: UnsupportedClaim[] = [];

  // 1. Verified facts — only what OUR deterministic checks measured.
  const verifiedFacts: VerifiedFact[] = [];
  if (research.dataSources.websiteFetched && research.dataSources.websiteScore !== null) {
    verifiedFacts.push({
      statement: `Website technical score measured at ${research.dataSources.websiteScore}/100.`,
      source: 'website-scorer (deterministic on fetched HTML)',
      measuredAt: (research as { capturedAt?: string }).capturedAt ?? null,
    });
  }
  for (const gap of gaps.gaps) {
    // Deterministic gap rules produce their own evidence strings from
    // the measured website analysis — those are verified observations.
    verifiedFacts.push({
      statement: clampStatement(`${gap.gap} — ${gap.evidence}`),
      source: 'gap detection rules (measured website analysis)',
      measuredAt: (research as { capturedAt?: string }).capturedAt ?? null,
    });
  }

  // 2. Source-derived observations — the strategy's observed[] claims,
  //    attributed to the research sources that produced them.
  const sourceDerivedObservations: SourceDerivedObservation[] = [];
  const unbackedObservations: string[] = [];
  for (const opportunity of strategy.opportunities) {
    for (const observed of opportunity.observed) {
      const backingEvidence = (research.evidence ?? []).find((e) =>
        observed.toLowerCase().includes(e.claim.toLowerCase().slice(0, 30))
      );
      if (backingEvidence) {
        sourceDerivedObservations.push({
          statement: clampStatement(observed),
          source: `${backingEvidence.kind}: ${backingEvidence.source}`,
          ...(backingEvidence.url ? { url: backingEvidence.url } : {}),
        });
      } else if (statementCitesASource(observed, research.evidence ?? [])) {
        sourceDerivedObservations.push({
          statement: clampStatement(observed),
          source: 'research evidence (self-cited) — verify against the fetched pages before quoting verbatim',
        });
      } else {
        // No backing evidence and no source citation: classify as an
        // observation of unknown provenance and flag it.
        sourceDerivedObservations.push({
          statement: clampStatement(observed),
          source: 'unattributed strategy claim — no backing research evidence recorded',
        });
        unbackedObservations.push(clampStatement(observed));
      }
    }
  }
  for (const unbacked of unbackedObservations) {
    unsupportedClaimsPlaceholder.push({
      statement: unbacked,
      reason:
        'Observed claim with no recorded research evidence and no source citation — treat as unverified before use in outreach.',
      severity: 'warning',
    });
  }

  // 3. AI inferences — inferred[] + expectedImpact, always labeled.
  const aiInferences: AiInference[] = [];
  for (const opportunity of strategy.opportunities) {
    for (const inferred of opportunity.inferred) {
      aiInferences.push({
        statement: clampStatement(inferred),
        derivedFrom: `inferred from observed facts of "${clampStatement(opportunity.title, 120)}"`,
      });
    }
    for (const impact of opportunity.expectedImpact) {
      aiInferences.push({
        statement: clampStatement(impact),
        derivedFrom: `expected impact (logical connection, NOT a measured outcome) of "${clampStatement(opportunity.title, 120)}"`,
      });
    }
  }

  // 4. Recommendations — prioritization, angles, service mapping,
  //    qualification. Advice, never facts.
  const recommendations: Recommendation[] = [];
  if (strategy.prioritization) {
    recommendations.push({
      statement: clampStatement(
        `Primary opportunity: ${strategy.prioritization.primary}. Why: ${strategy.prioritization.whyPrimary}`
      ),
      kind: 'prioritization',
      basis: 'evidence-strength ranking among detected opportunities',
    });
    if (strategy.prioritization.doNotPitch.length > 0) {
      recommendations.push({
        statement: clampStatement(`Do not pitch: ${strategy.prioritization.doNotPitch.join('; ')}`),
        kind: 'prioritization',
        basis: 'prioritization guidance',
      });
    }
  }
  if (strategy.angles) {
    const angles: OutreachAngles = strategy.angles;
    recommendations.push({
      statement: clampStatement(
        `Primary angle: ${angles.primaryAngle}. ${angles.whyThisAngle}`
      ),
      kind: 'angle',
      basis: 'most evidence-supported outreach framing',
    });
  }
  if (strategy.serviceMapping) {
    recommendations.push({
      statement: clampStatement(
        `Service mapping: ${strategy.serviceMapping.primaryService} (reason: ${strategy.serviceMapping.reason})`
      ),
      kind: 'service_mapping',
      basis: 'match between detected gaps and the user\u2019s configured offers',
    });
  }
  const qualification: Qualification = strategy.qualification;
  recommendations.push({
    statement: clampStatement(
      `Outreach potential: ${qualification.outreachPotential}${
        qualification.disqualifiers.length > 0 ? ` (disqualifiers: ${qualification.disqualifiers.join('; ')})` : ''
      }`
    ),
    kind: 'qualification',
    basis: 'deterministic qualification rules (never AI-decided)',
  });

  // 5. Unknowns — everything the pipeline could not determine.
  const unknowns: UnknownEntry[] = [];
  const unknownFields: Array<[string, string]> = [
    ['businessType', research.businessType],
    ['targetMarket', research.targetMarket],
    ['teamSizeEstimate', research.teamSizeEstimate],
    ['revenueEstimate', research.revenueEstimate],
    ['reviewsSentiment', research.reviewsSummary.sentiment],
    ['averageRating', research.reviewsSummary.averageRating],
  ];
  for (const [field, value] of unknownFields) {
    if (!value || value.toLowerCase() === 'unknown') {
      unknowns.push({ field, note: 'Not determined from the measured evidence.' });
    }
  }
  if (qualification.insufficientData) {
    unknowns.push({
      field: 'opportunity',
      note: 'Insufficient research data — no evidence-based opportunity was proposed.',
    });
  }
  const dmName = strategy.decisionMaker.name;
  const dmKnown =
    (input.contactHints?.ownerName && dmName === input.contactHints.ownerName) ||
    (input.contactHints?.bestContactPersonHint && dmName === input.contactHints.bestContactPersonHint) ||
    dmName === 'unknown';
  if (!dmKnown) {
    unknowns.push({
      field: 'decisionMaker',
      note: `Decision-maker "${dmName}" was not among the provided contact hints — verify before outreach.`,
    });
  }
  if (strategy.decisionMaker.role === 'unknown') {
    unknowns.push({ field: 'decisionMaker.role', note: 'No role determined from public data.' });
  }

  // Unsupported-claim detection across every opportunity.
  const unsupportedClaims: UnsupportedClaim[] = [...unsupportedClaimsPlaceholder];
  for (const opportunity of strategy.opportunities) {
    unsupportedClaims.push(...detectUnsupportedOpportunityClaims(opportunity, offerLabels));
  }
  const summary = strategy.howWeCanHelpSummary;
  if (GUARANTEE_LANGUAGE_RE.test(summary) || PERCENTAGE_RE.test(summary)) {
    unsupportedClaims.push({
      statement: clampStatement(summary),
      reason: 'Summary contains guaranteed-outcome or quantified language — outcomes cannot be guaranteed.',
      severity: 'blocking',
    });
  }

  // Verdict: derived, never inflated.
  let qualityVerdict: QualityVerdict;
  if (qualification.insufficientData) {
    qualityVerdict = 'insufficient';
  } else if (unsupportedClaims.some((c) => c.severity === 'blocking')) {
    qualityVerdict = 'partial';
  } else if (sourceDerivedObservations.length === 0 && verifiedFacts.length === 0) {
    qualityVerdict = 'insufficient';
  } else {
    qualityVerdict = 'evidence_supported';
  }

  return {
    assessedAt,
    dataFreshness: buildDataFreshness(research, assessedAt),
    sections: {
      verifiedFacts,
      sourceDerivedObservations,
      aiInferences,
      recommendations,
      unknowns,
    },
    unsupportedClaims,
    qualityVerdict,
    disclosure: REPORT_QUALITY_DISCLOSURE,
  };
}
