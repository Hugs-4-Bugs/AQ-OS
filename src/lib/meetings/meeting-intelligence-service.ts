// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Meeting Intelligence Service (NEW-04, issue #210)
//
// HONEST SCOPE — what this module is and is NOT:
//   • IS: rules-based structuring of POST-MEETING NOTES into traceable
//     meeting facts (outcomes, objections, buying signals, requirements,
//     pain points), candidate next actions, follow-up tasks, and a
//     human-confirmed pipeline stage proposal.
//   • IS NOT: call recording, transcription, or conversation
//     intelligence. Recording/transcription is SEPARATELY GATED and
//     DISABLED BY DESIGN in this package — no code path here records,
//     fetches, or transcribes audio, and callers requesting recording
//     mode are refused honestly (see assertSupportedExtractionMode).
//
// Traceability contract: every fact extracted from notes carries an
// `evidence` field quoting the exact note segment it came from. Items
// without evidence are dropped — no invented facts. classifyNoteText
// is PURE (no DB, no network, no AI provider calls): keyword and
// structure rules only.
//
// Pipeline updates NEVER bypass moveLeadToStage validation: the
// confirmation path delegates to the existing pipeline service and
// surfaces its errors honestly.
//
// Tenant isolation: every read/write is scoped by userId (the meeting
// owner). Foreign meetings resolve to "not found" with no existence
// leak.
// ═══════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';
import { moveLeadToStage } from '@/lib/pipeline-service';
import {
  CANONICAL_LEAD_STAGES,
  toCanonicalStage,
  type CanonicalLeadStage,
} from '@/lib/lead-stage-vocabulary';

// ── Limits (exported for routes/UI/tests) ───────────────────────────

export const MEETING_INTELLIGENCE_LIMITS = {
  /** Max facts kept per category. */
  MAX_FACT_ITEMS_PER_CATEGORY: 25,
  /** Max characters of a single fact statement. */
  MAX_FACT_TEXT_LENGTH: 500,
  /** Max characters of a single evidence quote. */
  MAX_EVIDENCE_LENGTH: 300,
  /** Max next-action entries kept. */
  MAX_NEXT_ACTIONS: 25,
  /** Max characters of a next-action text. */
  MAX_NEXT_ACTION_TEXT_LENGTH: 300,
  /** Max characters of a next-action assignee label. */
  MAX_NEXT_ACTION_ASSIGNEE_LENGTH: 100,
  /** Max characters of the stage reasoning trace. */
  MAX_STAGE_REASONING_LENGTH: 1000,
  /** Max note characters processed by the rules extractor (overflow ignored, honestly). */
  MAX_NOTE_LENGTH: 20000,
  /** Max follow-up tasks created per request. */
  MAX_FOLLOW_UP_TASKS: 20,
  /** Max characters of a follow-up task title. */
  MAX_FOLLOW_UP_TITLE_LENGTH: 200,
} as const;

// ── Vocabulary ──────────────────────────────────────────────────────

export const MEETING_FACT_CATEGORIES = [
  'outcomes',
  'objections',
  'buyingSignals',
  'requirements',
  'painPoints',
] as const;
export type MeetingFactCategory = (typeof MEETING_FACT_CATEGORIES)[number];

export const MEETING_CONFIDENCE_LEVELS = ['low', 'medium', 'high'] as const;
export type MeetingConfidence = (typeof MEETING_CONFIDENCE_LEVELS)[number];

export const MEETING_INTELLIGENCE_SOURCES = ['notes', 'manual'] as const;
export type MeetingIntelligenceSource = (typeof MEETING_INTELLIGENCE_SOURCES)[number];

export const PIPELINE_UPDATE_STATUSES = ['pending', 'confirmed', 'rejected'] as const;
export type PipelineUpdateStatus = (typeof PIPELINE_UPDATE_STATUSES)[number];

/**
 * Honest disclosure for the separately-gated recording feature. Reused
 * by the API (501 responses) and the UI notice so the wording cannot drift.
 */
export const RECORDING_TRANSCRIPTION_DISABLED_MESSAGE =
  'Call recording and transcription are not available in AcquisitionOS. ' +
  'Recording and conversation intelligence are separately gated and currently disabled by design. ' +
  'Only post-meeting notes are supported as an intelligence source.';

/** Extraction modes this package supports. Recording stays refused. */
const SUPPORTED_EXTRACTION_MODES = ['notes'] as const;

// ── Types ────────────────────────────────────────────────────────────

/** A fact with its traceability quote. `evidence` is required for extracted facts. */
export interface EvidencedFact {
  text: string;
  /** Verbatim note segment the fact was derived from. */
  evidence: string;
}

/** Stored (validated) facts shape, serialized into MeetingIntelligence.facts. */
export interface MeetingFacts {
  outcomes: EvidencedFact[];
  objections: EvidencedFact[];
  buyingSignals: EvidencedFact[];
  requirements: EvidencedFact[];
  painPoints: EvidencedFact[];
}

/** Stored (validated) next-action shape, serialized into MeetingIntelligence.nextActions. */
export interface StoredNextAction {
  text: string;
  dueAt: string | null;
  assignee: string | null;
  evidence: string;
}

/** Rules-based classification result (pre-persistence). */
export interface NoteClassification {
  facts: MeetingFacts;
  nextActions: Array<{ text: string; dueAt: string | null; assignee: string | null; evidence: string }>;
  proposedStage: CanonicalLeadStage | null;
  stageReasoning: string;
  confidence: MeetingConfidence;
  /** How many note characters were actually analyzed. */
  analyzedChars: number;
  /** True when the note exceeded MAX_NOTE_LENGTH and was truncated for analysis. */
  truncated: boolean;
}

export interface FactsValidationResult {
  valid: boolean;
  facts: MeetingFacts;
  errors: string[];
}

export type MeetingIntelligenceResult<T> =
  | { ok: true; intelligence: T }
  | {
      ok: false;
      error: string;
      code: 'validation' | 'not_found' | 'forbidden_state' | 'invalid_input' | 'pipeline_error';
    };

// ── Sanitization helpers ─────────────────────────────────────────────

const HTML_TAG_RE = /<\/?[a-z][^>]*>/gi;

/** True when the string contains anything that looks like an HTML tag. */
function containsHtml(value: string): boolean {
  return HTML_TAG_RE.test(value);
}

/** Strip HTML tags (used before rules matching so extraction is injection-safe). */
function stripHtml(value: string): string {
  return value.replace(HTML_TAG_RE, ' ');
}

function clampText(value: string, max: number): string {
  const trimmed = value.trim();
  return trimmed.length <= max ? trimmed : trimmed.slice(0, max);
}

// ── validateMeetingFacts ─────────────────────────────────────────────

function emptyFacts(): MeetingFacts {
  return {
    outcomes: [],
    objections: [],
    buyingSignals: [],
    requirements: [],
    painPoints: [],
  };
}

/**
 * Validate + normalize an unknown facts payload into the stored shape.
 *
 * Accepted item shapes per category (arrays of strings, per the API
 * contract, plus evidenced objects from the extractor):
 *   - "plain string fact"                      → { text, evidence: '' }
 *   - { text: "fact", evidence: "note quote" } → kept verbatim (bounded)
 *
 * Bounds: max 25 items per category, max 500 chars per text, max 300
 * chars per evidence quote. No HTML allowed anywhere.
 */
export function validateMeetingFacts(facts: unknown): FactsValidationResult {
  const errors: string[] = [];
  const result = emptyFacts();

  if (facts === null || facts === undefined) {
    // Absent facts are treated as empty (PUT may update nextActions only).
    return { valid: true, facts: result, errors: [] };
  }

  if (typeof facts !== 'object' || Array.isArray(facts)) {
    return {
      valid: false,
      facts: result,
      errors: ['Facts must be an object with categories: ' + MEETING_FACT_CATEGORIES.join(', ') + '.'],
    };
  }

  const input = facts as Record<string, unknown>;

  for (const category of MEETING_FACT_CATEGORIES) {
    const rawItems = input[category];

    if (rawItems === undefined || rawItems === null) {
      continue; // absent category → empty list
    }

    if (!Array.isArray(rawItems)) {
      errors.push(`Facts category "${category}" must be an array.`);
      continue;
    }

    if (rawItems.length > MEETING_INTELLIGENCE_LIMITS.MAX_FACT_ITEMS_PER_CATEGORY) {
      errors.push(
        `Facts category "${category}" has ${rawItems.length} items — at most ` +
          `${MEETING_INTELLIGENCE_LIMITS.MAX_FACT_ITEMS_PER_CATEGORY} are allowed.`
      );
      continue;
    }

    const seen = new Set<string>();
    for (const item of rawItems) {
      let text = '';
      let evidence = '';

      if (typeof item === 'string') {
        text = item.trim();
      } else if (typeof item === 'object' && item !== null && !Array.isArray(item)) {
        const obj = item as Record<string, unknown>;
        if (typeof obj.text !== 'string' || obj.text.trim().length === 0) {
          errors.push(`Facts category "${category}" contains an item without a non-empty text.`);
          continue;
        }
        text = obj.text.trim();
        evidence =
          typeof obj.evidence === 'string' ? obj.evidence.trim() : '';
      } else {
        errors.push(
          `Facts category "${category}" contains an invalid item — only strings or {text, evidence} objects are allowed.`
        );
        continue;
      }

      if (text.length === 0) {
        errors.push(`Facts category "${category}" contains an empty item.`);
        continue;
      }
      if (text.length > MEETING_INTELLIGENCE_LIMITS.MAX_FACT_TEXT_LENGTH) {
        errors.push(
          `Facts category "${category}" contains an item of ${text.length} characters — at most ` +
            `${MEETING_INTELLIGENCE_LIMITS.MAX_FACT_TEXT_LENGTH} are allowed.`
        );
        continue;
      }
      if (evidence.length > MEETING_INTELLIGENCE_LIMITS.MAX_EVIDENCE_LENGTH) {
        evidence = evidence.slice(0, MEETING_INTELLIGENCE_LIMITS.MAX_EVIDENCE_LENGTH);
      }
      if (containsHtml(text) || containsHtml(evidence)) {
        errors.push(`Facts category "${category}" contains HTML — only plain text is allowed.`);
        continue;
      }

      const dedupeKey = text.toLowerCase();
      if (seen.has(dedupeKey)) {
        continue; // silently de-duplicate exact repeats
      }
      seen.add(dedupeKey);
      result[category].push({ text, evidence });
    }
  }

  const unknownCategories = Object.keys(input).filter(
    (key) => !(MEETING_FACT_CATEGORIES as readonly string[]).includes(key)
  );
  if (unknownCategories.length > 0) {
    errors.push(
      `Unknown facts categories: ${unknownCategories.join(', ')}. Valid categories: ${MEETING_FACT_CATEGORIES.join(', ')}.`
    );
  }

  return { valid: errors.length === 0, facts: result, errors };
}

// ── validateNextActions ──────────────────────────────────────────────

export interface NextActionsValidationResult {
  valid: boolean;
  nextActions: StoredNextAction[];
  errors: string[];
}

/**
 * Validate + normalize an unknown nextActions payload into the stored
 * shape: [{text, dueAt (ISO string|null), assignee (string|null),
 * evidence (string)}]. Bounds and no-HTML rules mirror facts.
 */
export function validateNextActions(nextActions: unknown): NextActionsValidationResult {
  const errors: string[] = [];

  if (nextActions === null || nextActions === undefined) {
    return { valid: true, nextActions: [], errors: [] };
  }

  if (!Array.isArray(nextActions)) {
    return { valid: false, nextActions: [], errors: ['nextActions must be an array.'] };
  }

  if (nextActions.length > MEETING_INTELLIGENCE_LIMITS.MAX_NEXT_ACTIONS) {
    errors.push(
      `nextActions has ${nextActions.length} entries — at most ` +
        `${MEETING_INTELLIGENCE_LIMITS.MAX_NEXT_ACTIONS} are allowed.`
    );
    return { valid: false, nextActions: [], errors };
  }

  const result: StoredNextAction[] = [];

  for (const item of nextActions) {
    if (typeof item === 'string') {
      const text = item.trim();
      if (text.length === 0) {
        errors.push('nextActions contains an empty entry.');
        continue;
      }
      if (text.length > MEETING_INTELLIGENCE_LIMITS.MAX_NEXT_ACTION_TEXT_LENGTH) {
        errors.push(
          `nextActions entry exceeds ${MEETING_INTELLIGENCE_LIMITS.MAX_NEXT_ACTION_TEXT_LENGTH} characters.`
        );
        continue;
      }
      if (containsHtml(text)) {
        errors.push('nextActions contains HTML — only plain text is allowed.');
        continue;
      }
      result.push({ text, dueAt: null, assignee: null, evidence: '' });
      continue;
    }

    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      errors.push('nextActions entries must be strings or {text, dueAt?, assignee?} objects.');
      continue;
    }

    const obj = item as Record<string, unknown>;
    if (typeof obj.text !== 'string' || obj.text.trim().length === 0) {
      errors.push('nextActions contains an entry without a non-empty text.');
      continue;
    }

    const text = obj.text.trim();
    if (text.length > MEETING_INTELLIGENCE_LIMITS.MAX_NEXT_ACTION_TEXT_LENGTH) {
      errors.push(
        `nextActions entry exceeds ${MEETING_INTELLIGENCE_LIMITS.MAX_NEXT_ACTION_TEXT_LENGTH} characters.`
      );
      continue;
    }
    if (containsHtml(text)) {
      errors.push('nextActions contains HTML — only plain text is allowed.');
      continue;
    }

    let dueAt: string | null = null;
    if (obj.dueAt !== undefined && obj.dueAt !== null && obj.dueAt !== '') {
      if (typeof obj.dueAt !== 'string' || Number.isNaN(Date.parse(obj.dueAt))) {
        errors.push(`nextActions entry "${text.slice(0, 40)}" has an invalid dueAt date.`);
        continue;
      }
      dueAt = new Date(obj.dueAt).toISOString();
    }

    let assignee: string | null = null;
    if (obj.assignee !== undefined && obj.assignee !== null && obj.assignee !== '') {
      if (typeof obj.assignee !== 'string') {
        errors.push(`nextActions entry "${text.slice(0, 40)}" has an invalid assignee.`);
        continue;
      }
      assignee = obj.assignee.trim();
      if (assignee.length === 0) {
        assignee = null;
      } else if (assignee.length > MEETING_INTELLIGENCE_LIMITS.MAX_NEXT_ACTION_ASSIGNEE_LENGTH) {
        errors.push(`nextActions entry "${text.slice(0, 40)}" has an assignee longer than ${MEETING_INTELLIGENCE_LIMITS.MAX_NEXT_ACTION_ASSIGNEE_LENGTH} characters.`);
        continue;
      } else if (containsHtml(assignee)) {
        errors.push('nextActions contains HTML — only plain text is allowed.');
        continue;
      }
    }

    let evidence = '';
    if (typeof obj.evidence === 'string') {
      evidence = obj.evidence.trim().slice(0, MEETING_INTELLIGENCE_LIMITS.MAX_EVIDENCE_LENGTH);
      if (containsHtml(evidence)) {
        evidence = '';
      }
    }

    result.push({ text, dueAt, assignee, evidence });
  }

  return { valid: errors.length === 0, nextActions: result, errors };
}

// ── classifyNoteText (pure, rules-based) ──────────────────────────────

interface CategoryRule {
  category: MeetingFactCategory;
  /** Word-boundary, case-insensitive keyword regex. */
  pattern: RegExp;
}

const CATEGORY_RULES: CategoryRule[] = [
  {
    category: 'objections',
    pattern:
      /\b(concern(?:s|ed)?|worried|worry|hesitant|skeptical|too expensive|out of (?:their )?budget|budget constraints?|pushback|not convinced|needs? to think (?:it )?over|objection|too busy|can'?t justify|price (?:is|was) too high|unclear (?:on|about) (?:the )?(?:pricing|cost|value))\b/i,
  },
  {
    category: 'buyingSignals',
    pattern:
      /\b(interested|excited|keen|looking forward to|send (?:us |over |me )?(?:the |a )?proposal|wants? (?:a |the )?proposal|asked for (?:a |the )?proposal|ready to move forward|wants? to proceed|timeline (?:for|to)|budget (?:is |was )?approved|purchase order|sign(?:ed|ing)? (?:the |a )?(?:contract|agreement|deal)|when can we start|move (?:ahead|forward) with (?:this|you|us))\b/i,
  },
  {
    category: 'requirements',
    pattern:
      /\b(needs? to (?:have|support|include)|needs? (?:an? )?(?:integration|api|onboarding|sla|dashboard|report|export)|requires?|requirement|must (?:have|support|include)|has to (?:support|include)|needs? access to|specific(?:ation)?s? (?:are|include))\b/i,
  },
  {
    category: 'painPoints',
    pattern:
      /\b(struggling with|struggles? with|pain point|frustrat(?:ed|ing)|bottleneck|manual(?:ly)? (?:process|workflow|data entry)|wast(?:e|ing) (?:time|hours|money)|losing (?:customers|revenue|deals)|churn|inefficien(?:t|cy)|problem (?:is|with)|difficulty (?:with|in))\b/i,
  },
  {
    category: 'outcomes',
    pattern:
      /\b(outcome|we agreed|agreed to|decision (?:is|was|made)|decided (?:to|on)|concluded|next step(?:s)? (?:is|are|will be)|action plan|agreement reached|moving (?:on|ahead) to|will proceed|committed to)\b/i,
  },
];

/** Segments that indicate a candidate next action. */
const NEXT_ACTION_PATTERN =
  /^(?:[-*•]\s*(?:\[[ x]\]\s*)?)?(?:(?:action|todo|next step|follow[- ]?up(?: task)?)\s*[:\-]\s*|(?:i|we|they|he|she)\s+(?:will|'ll|should|need to|plan to)\s+|(?:please\s+)?(?:send|schedule|prepare|draft|share|follow up|call|book|set up|review|circle back)\b)/i;

/** Explicit ISO dates only — no invented dates. e.g. "by 2026-01-15". */
const DUE_AT_PATTERN = /\b(?:by|due(?:\s+(?:on|by))?|before)\s+(\d{4}-\d{2}-\d{2})\b/i;

/** Split a note into analyzable segments: lines, then sentences. */
function splitNoteIntoSegments(note: string): string[] {
  const segments: string[] = [];
  for (const line of note.split(/\r?\n/)) {
    const cleanedLine = stripHtml(line).trim();
    if (cleanedLine.length === 0) continue;
    // Bullet lines are atomic segments; prose lines split into sentences.
    if (/^[-*•]|\d+[.)]\s/.test(cleanedLine)) {
      segments.push(cleanedLine.replace(/^[-*•]\s*|^(\d+)[.)]\s*/, '').trim());
      continue;
    }
    for (const sentence of cleanedLine.split(/(?<=[.!?])\s+/)) {
      const trimmed = sentence.trim();
      if (trimmed.length > 0) segments.push(trimmed);
    }
  }
  return segments;
}

/** Parse an honest due date from a segment (ISO YYYY-MM-DD only, else null). */
function extractDueAt(segment: string): string | null {
  const match = DUE_AT_PATTERN.exec(segment);
  if (!match) return null;
  const parsed = new Date(`${match[1]}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString();
}

/**
 * PURE, rules-based extraction of candidate meeting intelligence from
 * post-meeting note text. NO AI provider calls, no network, no DB.
 *
 * Honesty rules:
 *   - every returned fact/next-action quotes the note segment it came
 *     from in `evidence` (verbatim, bounded);
 *   - items without a matching note segment are never produced (there
 *     is no invention path — facts only come from matched segments);
 *   - proposedStage is proposed only from explicit stage-transition
 *     language found in the note, or the conservative post-meeting
 *     default (meeting_completed) when any note content exists;
 *   - notes longer than MAX_NOTE_LENGTH are analyzed up to the limit
 *     and flagged `truncated` (never silently pretending full coverage).
 */
export function classifyNoteText(note: string): NoteClassification {
  const facts = emptyFacts();
  const nextActions: NoteClassification['nextActions'] = [];

  const rawNote = typeof note === 'string' ? note : '';
  const truncated = rawNote.length > MEETING_INTELLIGENCE_LIMITS.MAX_NOTE_LENGTH;
  const noteText = truncated
    ? rawNote.slice(0, MEETING_INTELLIGENCE_LIMITS.MAX_NOTE_LENGTH)
    : rawNote;

  const segments = splitNoteIntoSegments(noteText);

  for (const segment of segments) {
    // Facts: match segment against each category's keyword rules.
    for (const rule of CATEGORY_RULES) {
      if (facts[rule.category].length >= MEETING_INTELLIGENCE_LIMITS.MAX_FACT_ITEMS_PER_CATEGORY) {
        continue;
      }
      if (!rule.pattern.test(segment)) continue;

      const text = clampText(segment, MEETING_INTELLIGENCE_LIMITS.MAX_FACT_TEXT_LENGTH);
      if (text.length === 0) continue;
      const evidence = clampText(segment, MEETING_INTELLIGENCE_LIMITS.MAX_EVIDENCE_LENGTH);
      if (evidence.length === 0) continue; // no evidence quote → dropped

      if (facts[rule.category].some((f) => f.text.toLowerCase() === text.toLowerCase())) {
        continue;
      }
      facts[rule.category].push({ text, evidence });
    }

    // Next actions: structural/keyword match + explicit ISO due dates.
    if (nextActions.length < MEETING_INTELLIGENCE_LIMITS.MAX_NEXT_ACTIONS) {
      const actionText = segment.replace(/^[-*•]\s*(?:\[[ x]\]\s*)?/, '').trim();
      if (actionText.length > 0 && NEXT_ACTION_PATTERN.test(actionText)) {
        const text = clampText(actionText, MEETING_INTELLIGENCE_LIMITS.MAX_NEXT_ACTION_TEXT_LENGTH);
        const evidence = clampText(actionText, MEETING_INTELLIGENCE_LIMITS.MAX_EVIDENCE_LENGTH);
        if (
          text.length > 0 &&
          evidence.length > 0 &&
          !containsHtml(text) &&
          !nextActions.some((a) => a.text.toLowerCase() === text.toLowerCase())
        ) {
          nextActions.push({
            text,
            dueAt: extractDueAt(actionText),
            assignee: null, // no invented assignees — rules cannot honestly attribute
            evidence,
          });
        }
      }
    }
  }

  const stageProposal = proposeStageFromFacts(facts, segments);

  return {
    facts,
    nextActions,
    proposedStage: stageProposal.stage,
    stageReasoning: stageProposal.reasoning,
    confidence: stageProposal.confidence,
    analyzedChars: noteText.length,
    truncated,
  };
}

// ── Stage proposal (conservative, evidence-based) ─────────────────────

/** Explicit loss language → closed_lost. */
const LOSS_SIGNAL_PATTERN =
  /\b(not moving forward|went with another|chose (?:a |another )?(?:competitor|provider|vendor)|decided to pass|pass(?:ing)? on (?:this|the offer|the deal)|no longer interested|dropped (?:the|this) (?:deal|project))\b/i;

/** Explicit win language → closed_won. */
const WIN_SIGNAL_PATTERN =
  /\b(signed (?:with us|the (?:agreement|contract|deal))|ready to move forward with (?:us|acquisitionos)|chose us|went with (?:us|our offer)|we won (?:the|this) (?:deal|account))\b/i;

/** Negotiation-stage language. */
const NEGOTIATION_SIGNAL_PATTERN =
  /\b(negotiat\w*|pricing (?:discussion|talks?)|talked (?:about )?budget|discussing (?:terms|pricing)|asked (?:about )?pricing|wants? a discount|terms (?:discussion|review))\b/i;

function proposeStageFromFacts(
  facts: MeetingFacts,
  segments: string[]
): { stage: CanonicalLeadStage | null; reasoning: string; confidence: MeetingConfidence } {
  const noteText = segments.join(' ');

  const matchWithEvidence = (pattern: RegExp): string | null => {
    for (const segment of segments) {
      if (pattern.test(segment)) return segment;
    }
    return null;
  };

  const lossEvidence = matchWithEvidence(LOSS_SIGNAL_PATTERN);
  if (lossEvidence) {
    return {
      stage: 'closed_lost',
      reasoning: `Explicit loss language detected in note: "${clampText(lossEvidence, MEETING_INTELLIGENCE_LIMITS.MAX_EVIDENCE_LENGTH)}"`,
      confidence: 'high',
    };
  }

  const winEvidence = matchWithEvidence(WIN_SIGNAL_PATTERN);
  if (winEvidence) {
    return {
      stage: 'closed_won',
      reasoning: `Explicit win language detected in note: "${clampText(winEvidence, MEETING_INTELLIGENCE_LIMITS.MAX_EVIDENCE_LENGTH)}"`,
      confidence: 'high',
    };
  }

  const negotiationEvidence = matchWithEvidence(NEGOTIATION_SIGNAL_PATTERN);
  if (negotiationEvidence) {
    return {
      stage: 'negotiation',
      reasoning: `Negotiation signals detected in note: "${clampText(negotiationEvidence, MEETING_INTELLIGENCE_LIMITS.MAX_EVIDENCE_LENGTH)}"`,
      confidence: 'medium',
    };
  }

  // Default post-meeting proposal: notes captured means the meeting was
  // held — the canonical lifecycle position is meeting_completed. Only
  // proposed when there is actual note content to back it.
  if (noteText.trim().length > 0) {
    return {
      stage: 'meeting_completed',
      reasoning:
        'No explicit stage-transition language found; defaulting to the post-meeting position (notes captured = meeting held).',
      confidence: 'low',
    };
  }

  return { stage: null, reasoning: '', confidence: 'low' };
}

// ── Recording mode refusal (honest 501 boundary) ──────────────────────

/**
 * Refuse recording/transcription extraction modes honestly. Returns an
 * error result the caller can surface as HTTP 501.
 */
export function assertSupportedExtractionMode(
  mode: unknown
): { ok: true } | { ok: false; error: string; status: 501 | 400 } {
  if (mode === undefined || mode === null || mode === '') {
    return { ok: true }; // default mode is 'notes'
  }
  if (typeof mode !== 'string') {
    return { ok: false, error: 'Invalid extraction mode — expected a string.', status: 400 };
  }
  const normalized = mode.trim().toLowerCase();
  if ((SUPPORTED_EXTRACTION_MODES as readonly string[]).includes(normalized)) {
    return { ok: true };
  }
  if (['recording', 'transcription', 'transcript', 'audio'].includes(normalized)) {
    return { ok: false, error: RECORDING_TRANSCRIPTION_DISABLED_MESSAGE, status: 501 };
  }
  return {
    ok: false,
    error: `Unsupported extraction mode "${mode}". Supported modes: ${SUPPORTED_EXTRACTION_MODES.join(', ')}.`,
    status: 400,
  };
}

// ── Row parsing (TEXT JSON columns → typed view) ───────────────────────

export interface ParsedMeetingIntelligence {
  id: string;
  meetingId: string;
  facts: MeetingFacts;
  nextActions: StoredNextAction[];
  proposedStage: string | null;
  stageReasoning: string | null;
  confidence: string;
  pipelineStatus: string;
  confirmedBy: string | null;
  confirmedAt: string | null;
  source: string;
  researchContext: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
}

function safeJsonParse(raw: string | null | undefined): unknown {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

/** Parse a raw MeetingIntelligence row into a typed, display-safe view. */
export function parseIntelligenceRow(row: {
  id: string;
  meetingId: string;
  facts: string | null;
  nextActions: string | null;
  proposedStage: string | null;
  stageReasoning: string | null;
  confidence: string;
  pipelineStatus: string;
  confirmedBy: string | null;
  confirmedAt: Date | string | null;
  source: string;
  researchContext: string | null;
  createdAt: Date | string;
  updatedAt: Date | string;
}): ParsedMeetingIntelligence {
  const facts = safeJsonParse(row.facts);
  const validatedFacts = validateMeetingFacts(facts);
  const nextActions = safeJsonParse(row.nextActions);
  const validatedNextActions = validateNextActions(nextActions);
  const researchContext = safeJsonParse(row.researchContext);

  return {
    id: row.id,
    meetingId: row.meetingId,
    facts: validatedFacts.facts,
    nextActions: validatedNextActions.nextActions,
    proposedStage: row.proposedStage,
    stageReasoning: row.stageReasoning,
    confidence: row.confidence,
    pipelineStatus: row.pipelineStatus,
    confirmedBy: row.confirmedBy,
    confirmedAt: row.confirmedAt ? new Date(row.confirmedAt).toISOString() : null,
    source: row.source,
    researchContext: (researchContext as Record<string, unknown> | undefined) ?? null,
    createdAt: new Date(row.createdAt).toISOString(),
    updatedAt: new Date(row.updatedAt).toISOString(),
  };
}

// ── upsertMeetingIntelligence ────────────────────────────────────────

export interface UpsertMeetingIntelligenceInput {
  meetingId: string;
  userId: string;
  orgId?: string | null;
  facts?: unknown;
  nextActions?: unknown;
  proposedStage?: string | null;
  stageReasoning?: string | null;
  confidence?: string;
  source?: string;
}

/**
 * Tenant-guarded upsert of the meeting intelligence row.
 *
 * The meeting is verified via db.meeting.findFirst({id, userId}) FIRST —
 * foreign meetings are rejected as not_found (no existence leak).
 *
 * proposedStage is validated against the canonical stage vocabulary
 * (CANONICAL_LEAD_STAGES) and normalized via toCanonicalStage.
 *
 * Pipeline-state semantics on update: when the proposedStage CHANGES, a
 * fresh proposal is pending confirmation again (pipelineStatus resets to
 * 'pending', confirmedBy/confirmedAt cleared). An unchanged proposedStage
 * preserves the existing confirmation state so an already-confirmed
 * update cannot be silently re-armed.
 */
export async function upsertMeetingIntelligence(
  input: UpsertMeetingIntelligenceInput
): Promise<MeetingIntelligenceResult<ParsedMeetingIntelligence>> {
  if (!input.meetingId || !input.userId) {
    return { ok: false, error: 'meetingId and userId are required.', code: 'invalid_input' };
  }

  // Tenant guard FIRST — reject foreign meetings.
  const meeting = await db.meeting.findFirst({
    where: { id: input.meetingId, userId: input.userId },
  });
  if (!meeting) {
    return { ok: false, error: 'Meeting not found.', code: 'not_found' };
  }

  const factsValidation = validateMeetingFacts(input.facts);
  if (!factsValidation.valid) {
    return { ok: false, error: factsValidation.errors.join(' '), code: 'validation' };
  }

  const nextActionsValidation = validateNextActions(input.nextActions);
  if (!nextActionsValidation.valid) {
    return { ok: false, error: nextActionsValidation.errors.join(' '), code: 'validation' };
  }

  // Canonical stage validation.
  let proposedStage: string | null = null;
  if (input.proposedStage !== undefined && input.proposedStage !== null && input.proposedStage !== '') {
    const canonical = toCanonicalStage(input.proposedStage);
    if (!canonical) {
      return {
        ok: false,
        error: `Invalid pipeline stage "${input.proposedStage}". Valid stages: ${CANONICAL_LEAD_STAGES.join(', ')}`,
        code: 'validation',
      };
    }
    proposedStage = canonical;
  }

  const confidence = input.confidence ?? 'medium';
  if (!(MEETING_CONFIDENCE_LEVELS as readonly string[]).includes(confidence)) {
    return {
      ok: false,
      error: `Invalid confidence "${confidence}". Valid values: ${MEETING_CONFIDENCE_LEVELS.join(', ')}.`,
      code: 'validation',
    };
  }

  const source = input.source ?? 'notes';
  if (!(MEETING_INTELLIGENCE_SOURCES as readonly string[]).includes(source)) {
    return {
      ok: false,
      error: `Invalid source "${source}". Valid values: ${MEETING_INTELLIGENCE_SOURCES.join(', ')}. Recording/transcription is not a valid source.`,
      code: 'validation',
    };
  }

  let stageReasoning: string | null = null;
  if (input.stageReasoning !== undefined && input.stageReasoning !== null && input.stageReasoning !== '') {
    if (typeof input.stageReasoning !== 'string' || containsHtml(input.stageReasoning)) {
      return { ok: false, error: 'stageReasoning must be plain text.', code: 'validation' };
    }
    stageReasoning = clampText(input.stageReasoning, MEETING_INTELLIGENCE_LIMITS.MAX_STAGE_REASONING_LENGTH);
  }

  const existing = await db.meetingIntelligence.findFirst({
    where: { meetingId: input.meetingId, userId: input.userId },
  });

  const data = {
    userId: input.userId,
    orgId: input.orgId ?? meeting.orgId ?? null,
    facts: JSON.stringify(factsValidation.facts),
    nextActions: JSON.stringify(nextActionsValidation.nextActions),
    proposedStage,
    stageReasoning,
    confidence,
    source,
    ...(existing && existing.proposedStage === proposedStage
      ? { pipelineStatus: existing.pipelineStatus, confirmedBy: existing.confirmedBy, confirmedAt: existing.confirmedAt }
      : { pipelineStatus: 'pending', confirmedBy: null, confirmedAt: null }),
  };

  const row = existing
    ? await db.meetingIntelligence.update({ where: { meetingId: input.meetingId }, data })
    : await db.meetingIntelligence.create({ data: { ...data, meetingId: input.meetingId } });

  return { ok: true, intelligence: parseIntelligenceRow(row) };
}

// ── extractFromNotes ─────────────────────────────────────────────────

/** Build the bounded lead-research snapshot stored on the intelligence row. */
function buildResearchContext(
  lead: { businessName: string; opportunityNotes?: string | null; notes?: string | null; scoreReasoning?: string | null } | null
): string | null {
  if (!lead) return null;
  const researchContext = {
    businessName: lead.businessName,
    opportunityNotes: lead.opportunityNotes
      ? lead.opportunityNotes.slice(0, MEETING_INTELLIGENCE_LIMITS.MAX_EVIDENCE_LENGTH * 4)
      : null,
    notes: lead.notes ? lead.notes.slice(0, MEETING_INTELLIGENCE_LIMITS.MAX_EVIDENCE_LENGTH * 4) : null,
    scoreReasoning: lead.scoreReasoning
      ? lead.scoreReasoning.slice(0, MEETING_INTELLIGENCE_LIMITS.MAX_EVIDENCE_LENGTH * 4)
      : null,
    capturedAt: new Date().toISOString(),
  };
  return JSON.stringify(researchContext);
}

export type ExtractFromNotesResult =
  | { ok: true; intelligence: ParsedMeetingIntelligence; classification: NoteClassification }
  | { ok: false; error: string; code: 'not_found' | 'validation' };

/**
 * Run the rules-based extractor against the meeting's post-meeting
 * notes, snapshot the linked lead's research context, and persist the
 * result via upsertMeetingIntelligence (source='notes').
 *
 * Recording/transcription is NOT a source here — notes only, by design.
 */
export async function extractFromNotes(params: {
  meetingId: string;
  userId: string;
}): Promise<ExtractFromNotesResult> {
  const meeting = await db.meeting.findFirst({
    where: { id: params.meetingId, userId: params.userId },
  });
  if (!meeting) {
    return { ok: false, error: 'Meeting not found.', code: 'not_found' };
  }

  const notes = typeof meeting.notes === 'string' ? meeting.notes : '';
  if (notes.trim().length === 0) {
    return {
      ok: false,
      error: 'This meeting has no post-meeting notes to analyze.',
      code: 'validation',
    };
  }

  // Linked lead research snapshot — tenant-scoped lookup (userId, or the
  // meeting's own org when the lead is an org-owned record).
  let lead: {
    businessName: string;
    opportunityNotes?: string | null;
    notes?: string | null;
    scoreReasoning?: string | null;
  } | null = null;
  if (meeting.leadId) {
    lead = await db.lead.findFirst({
      where: meeting.orgId
        ? { id: meeting.leadId, OR: [{ userId: params.userId }, { orgId: meeting.orgId }] }
        : { id: meeting.leadId, userId: params.userId },
      select: {
        businessName: true,
        opportunityNotes: true,
        notes: true,
        scoreReasoning: true,
      },
    });
  }

  const classification = classifyNoteText(notes);

  const upsert = await upsertMeetingIntelligence({
    meetingId: params.meetingId,
    userId: params.userId,
    orgId: meeting.orgId ?? null,
    facts: classification.facts,
    nextActions: classification.nextActions,
    proposedStage: classification.proposedStage,
    stageReasoning: classification.stageReasoning,
    confidence: classification.confidence,
    source: 'notes',
  });
  if (!upsert.ok) {
    return { ok: false, error: upsert.error, code: 'validation' };
  }

  // Attach the research snapshot (kept out of the generic upsert input
  // so manual edits cannot fabricate a research context).
  const researchContext = buildResearchContext(lead);
  let row = upsert.intelligence;
  if (researchContext) {
    const updated = await db.meetingIntelligence.update({
      where: { meetingId: params.meetingId },
      data: { researchContext },
    });
    row = parseIntelligenceRow(updated);
  }

  return { ok: true, intelligence: row, classification };
}

// ── getMeetingIntelligence ───────────────────────────────────────────

export interface MeetingIntelligenceBundle {
  meeting: {
    id: string;
    title: string;
    status: string;
    startDateTime: Date;
    leadId: string | null;
    hasNotes: boolean;
  };
  intelligence: ParsedMeetingIntelligence | null;
  followUpTasks: Array<{
    id: string;
    title: string;
    status: string;
    priority: string;
    dueAt: string | null;
    meetingId: string | null;
    leadId: string | null;
    createdAt: string;
  }>;
}

/**
 * Fetch the meeting (tenant-scoped), its intelligence row, and the
 * follow-up tasks created from it. Foreign meetings → null.
 */
export async function getMeetingIntelligence(params: {
  meetingId: string;
  userId: string;
}): Promise<MeetingIntelligenceBundle | null> {
  const meeting = await db.meeting.findFirst({
    where: { id: params.meetingId, userId: params.userId },
  });
  if (!meeting) return null;

  const [intelligenceRow, tasks] = await Promise.all([
    db.meetingIntelligence.findFirst({
      where: { meetingId: params.meetingId, userId: params.userId },
    }),
    db.task.findMany({
      where: { meetingId: params.meetingId, userId: params.userId },
      orderBy: { createdAt: 'asc' },
    }),
  ]);

  return {
    meeting: {
      id: meeting.id,
      title: meeting.title,
      status: meeting.status,
      startDateTime: meeting.startDateTime,
      leadId: meeting.leadId,
      hasNotes: typeof meeting.notes === 'string' && meeting.notes.trim().length > 0,
    },
    intelligence: intelligenceRow ? parseIntelligenceRow(intelligenceRow) : null,
    followUpTasks: tasks.map((task: {
      id: string;
      title: string;
      status: string;
      priority: string;
      dueAt: Date | string | null;
      meetingId: string | null;
      leadId: string | null;
      createdAt: Date | string;
    }) => ({
      id: task.id,
      title: task.title,
      status: task.status,
      priority: task.priority,
      dueAt: task.dueAt ? new Date(task.dueAt).toISOString() : null,
      meetingId: task.meetingId,
      leadId: task.leadId,
      createdAt: new Date(task.createdAt).toISOString(),
    })),
  };
}

// ── createFollowUpTasks ──────────────────────────────────────────────

export const TASK_PRIORITIES = ['low', 'medium', 'high', 'urgent'] as const;
export type TaskPriority = (typeof TASK_PRIORITIES)[number];

export interface FollowUpTaskInput {
  title: string;
  dueAt?: string | null;
  priority?: string;
}

/**
 * Create follow-up Task rows linked to the meeting (meetingId), its lead
 * (leadId, when the meeting has one), and the acting user. Tenant guard:
 * the meeting must belong to the user. Bounded at 20 tasks per call.
 */
export async function createFollowUpTasks(params: {
  meetingId: string;
  userId: string;
  actorId: string;
  tasks: FollowUpTaskInput[];
}): Promise<
  | { ok: true; tasks: Array<{ id: string; title: string; priority: string; status: string; dueAt: string | null; meetingId: string; leadId: string | null }> }
  | { ok: false; error: string; code: 'validation' | 'not_found' | 'invalid_input' }
> {
  if (!params.meetingId || !params.userId || !params.actorId) {
    return { ok: false, error: 'meetingId, userId and actorId are required.', code: 'invalid_input' };
  }
  if (!Array.isArray(params.tasks) || params.tasks.length === 0) {
    return { ok: false, error: 'tasks must be a non-empty array.', code: 'invalid_input' };
  }
  if (params.tasks.length > MEETING_INTELLIGENCE_LIMITS.MAX_FOLLOW_UP_TASKS) {
    return {
      ok: false,
      error: `Cannot create more than ${MEETING_INTELLIGENCE_LIMITS.MAX_FOLLOW_UP_TASKS} follow-up tasks per request (got ${params.tasks.length}).`,
      code: 'validation',
    };
  }

  const meeting = await db.meeting.findFirst({
    where: { id: params.meetingId, userId: params.userId },
  });
  if (!meeting) {
    return { ok: false, error: 'Meeting not found.', code: 'not_found' };
  }

  const normalized: Array<{ title: string; dueAt: Date | null; priority: TaskPriority }> = [];
  const seen = new Set<string>();
  for (const task of params.tasks) {
    if (typeof task !== 'object' || task === null) {
      return { ok: false, error: 'Each task must be an object with a title.', code: 'validation' };
    }
    const title = typeof task.title === 'string' ? task.title.trim() : '';
    if (title.length === 0) {
      return { ok: false, error: 'Task titles must be non-empty.', code: 'validation' };
    }
    if (title.length > MEETING_INTELLIGENCE_LIMITS.MAX_FOLLOW_UP_TITLE_LENGTH) {
      return {
        ok: false,
        error: `Task titles are limited to ${MEETING_INTELLIGENCE_LIMITS.MAX_FOLLOW_UP_TITLE_LENGTH} characters.`,
        code: 'validation',
      };
    }
    if (containsHtml(title)) {
      return { ok: false, error: 'Task titles must be plain text (no HTML).', code: 'validation' };
    }
    const dedupeKey = title.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    let dueAt: Date | null = null;
    if (task.dueAt !== undefined && task.dueAt !== null && task.dueAt !== '') {
      if (typeof task.dueAt !== 'string' || Number.isNaN(Date.parse(task.dueAt))) {
        return { ok: false, error: `Task "${title.slice(0, 40)}" has an invalid dueAt date.`, code: 'validation' };
      }
      dueAt = new Date(task.dueAt);
    }

    const priority =
      task.priority !== undefined && task.priority !== null && task.priority !== ''
        ? task.priority
        : 'medium';
    if (!(TASK_PRIORITIES as readonly string[]).includes(priority)) {
      return {
        ok: false,
        error: `Invalid task priority "${priority}". Valid values: ${TASK_PRIORITIES.join(', ')}.`,
        code: 'validation',
      };
    }

    normalized.push({ title, dueAt, priority: priority as TaskPriority });
  }

  if (normalized.length === 0) {
    return { ok: false, error: 'No valid tasks to create (all were empty or duplicates).', code: 'validation' };
  }

  const created = await Promise.all(
    normalized.map((task) =>
      db.task.create({
        data: {
          userId: params.actorId,
          orgId: meeting.orgId ?? null,
          leadId: meeting.leadId ?? null,
          meetingId: meeting.id,
          title: task.title,
          priority: task.priority,
          dueAt: task.dueAt,
          status: 'open',
        },
      })
    )
  );

  return {
    ok: true,
    tasks: created.map((task: { id: string; title: string; priority: string; status: string; dueAt: Date | string | null; meetingId: string | null; leadId: string | null }) => ({
      id: task.id,
      title: task.title,
      priority: task.priority,
      status: task.status,
      dueAt: task.dueAt ? new Date(task.dueAt).toISOString() : null,
      meetingId: task.meetingId ?? meeting.id,
      leadId: task.leadId,
    })),
  };
}

// ── Pipeline update confirmation ─────────────────────────────────────

/**
 * Confirm the proposed pipeline stage. Only valid while
 * pipelineStatus === 'pending' AND proposedStage is set. Delegates the
 * actual lead move to the EXISTING moveLeadToStage (never bypassing its
 * validation) and surfaces its errors honestly. On success the row is
 * marked confirmed (confirmedBy + confirmedAt).
 */
export async function confirmPipelineUpdate(params: {
  meetingId: string;
  userId: string;
}): Promise<MeetingIntelligenceResult<ParsedMeetingIntelligence>> {
  const intelligence = await db.meetingIntelligence.findFirst({
    where: { meetingId: params.meetingId, userId: params.userId },
  });
  if (!intelligence) {
    return { ok: false, error: 'Meeting intelligence not found for this meeting.', code: 'not_found' };
  }

  if (intelligence.pipelineStatus !== 'pending') {
    return {
      ok: false,
      error: `Pipeline update is already ${intelligence.pipelineStatus} — only pending updates can be confirmed.`,
      code: 'forbidden_state',
    };
  }

  if (!intelligence.proposedStage) {
    return {
      ok: false,
      error: 'No pipeline stage has been proposed for this meeting.',
      code: 'forbidden_state',
    };
  }

  const meeting = await db.meeting.findFirst({
    where: { id: params.meetingId, userId: params.userId },
  });
  if (!meeting) {
    return { ok: false, error: 'Meeting not found.', code: 'not_found' };
  }
  if (!meeting.leadId) {
    return {
      ok: false,
      error: 'This meeting is not linked to a lead — there is no pipeline to update.',
      code: 'forbidden_state',
    };
  }

  // NEVER bypass moveLeadToStage validation — delegate and check.
  const move = await moveLeadToStage(meeting.leadId, intelligence.proposedStage, params.userId);
  if (!move.success) {
    return {
      ok: false,
      error: move.error ?? 'Pipeline stage update failed.',
      code: 'pipeline_error',
    };
  }

  const updated = await db.meetingIntelligence.update({
    where: { meetingId: params.meetingId },
    data: {
      pipelineStatus: 'confirmed',
      confirmedBy: params.userId,
      confirmedAt: new Date(),
    },
  });

  return { ok: true, intelligence: parseIntelligenceRow(updated) };
}

/**
 * Reject the proposed pipeline update. Only valid while
 * pipelineStatus === 'pending'. No lead state is touched.
 */
export async function rejectPipelineUpdate(params: {
  meetingId: string;
  userId: string;
}): Promise<MeetingIntelligenceResult<ParsedMeetingIntelligence>> {
  const intelligence = await db.meetingIntelligence.findFirst({
    where: { meetingId: params.meetingId, userId: params.userId },
  });
  if (!intelligence) {
    return { ok: false, error: 'Meeting intelligence not found for this meeting.', code: 'not_found' };
  }

  if (intelligence.pipelineStatus !== 'pending') {
    return {
      ok: false,
      error: `Pipeline update is already ${intelligence.pipelineStatus} — only pending updates can be rejected.`,
      code: 'forbidden_state',
    };
  }

  const updated = await db.meetingIntelligence.update({
    where: { meetingId: params.meetingId },
    data: { pipelineStatus: 'rejected' },
  });

  return { ok: true, intelligence: parseIntelligenceRow(updated) };
}
