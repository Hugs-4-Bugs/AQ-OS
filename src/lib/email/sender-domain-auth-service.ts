// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Sender Domain Authentication Visibility (NEW-02 remainder, issue #208)
//
// REAL DNS-based SPF / DKIM / DMARC visibility for sending domains.
//
// HONESTY CONTRACT (this is VISIBILITY, not certification):
//   - These checks surface what is PUBLISHED IN DNS. A passing SPF or
//     DKIM lookup is NOT proof that the caller owns the inbox, NOT
//     proof of inbox placement, and NOT a deliverability guarantee.
//     The service never claims a domain is "verified healthy".
//   - DNS errors are reported as status 'unknown' with the underlying
//     reason — never guessed. A "no record" answer (ENOTFOUND/ENODATA)
//     is reported as 'missing' (SPF/DMARC) or 'none_found' (DKIM):
//     absence of a record is an observation, not a verdict.
//   - DKIM is inherently multi-selector: the check covers a documented
//     default selector list plus caller-provided selectors. "none_found"
//     means none of the CHECKED selectors matched — it is NOT proof
//     that the domain publishes no DKIM at all.
//   - Mailbox WARMUP is NOT implemented in AcquisitionOS (no
//     authorized provider contract exists for warmup exchanges) — no
//     warmup data is returned because none exists. This is stated in
//     `resolverNote` on every result.
//
// DNS INJECTION: all lookups go through the injected `DnsResolver`
// interface (node dns.promises.Resolver in production routes; fake
// resolvers in tests — ZERO real network in tests).
// ═══════════════════════════════════════════════════════════════════

// ── Types ───────────────────────────────────────────────────────────

/**
 * Injected DNS dependency. Mirrors node's dns.promises.Resolver:
 * resolveTxt returns the TXT records for a domain, where EACH record is
 * an array of string chunks (per node semantics, chunks of one record
 * are concatenated to form the record's text).
 */
export interface DnsResolver {
  resolveTxt(domain: string): Promise<string[][]>;
}

export type DomainAuthStatus =
  | 'pass'
  | 'softfail'
  | 'hardfail'
  | 'neutral'
  | 'missing'
  | 'none_found'
  | 'unknown';

export interface SpfResult {
  status: DomainAuthStatus;
  record?: string;
  allQualifier?: string;
  mechanisms?: string[];
  note?: string;
}

export interface DkimResult {
  status: DomainAuthStatus;
  selectorsFound: string[];
  note?: string;
}

export interface DmarcResult {
  status: DomainAuthStatus;
  record?: string;
  policy?: string;
  pct?: number;
  rua?: string;
  note?: string;
}

export interface DomainAuthResult {
  domain: string;
  spf: SpfResult;
  dkim: DkimResult;
  dmarc: DmarcResult;
  checkedAt: string;
  /**
   * What the resolver did + the standing honesty notes (visibility not
   * certification; warmup not implemented).
   */
  resolverNote: string;
}

export interface SenderDomainsHealth {
  results: DomainAuthResult[];
  summary: {
    total: number;
    spf: Record<string, number>;
    dkim: Record<string, number>;
    dmarc: Record<string, number>;
    note: string;
  };
}

/** Documented default DKIM selector list (best-effort coverage). */
export const DEFAULT_DKIM_SELECTORS = ['default', 'google', 's1', 'k1', 'dkim', 'mail'] as const;

export const VISIBILITY_DISCLAIMER =
  'DNS-based visibility only — records found in DNS are not proof of inbox ownership or deliverability. Mailbox warmup is NOT implemented in AcquisitionOS (no authorized provider contract).';

// ── Domain input validation (injection-safe) ───────────────────────

const DOMAIN_PATTERN =
  /^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$/;

/**
 * Accept only plain LDH domain names (letters, digits, hyphens, dots).
 * Anything else (weird characters, spaces, control chars, DNS label
 * overflow) is rejected so the value can never be abused downstream.
 */
/** Raw input containing any whitespace/control character is hostile
 *  (a trailing "\n" must not sneak past the regex $ anchor). */
function hasHostileCharacters(value: string): boolean {
  return /[\s\u0000-\u001f\u007f]/.test(value);
}

export function isValidDomainName(domain: string): boolean {
  if (typeof domain !== 'string') return false;
  if (hasHostileCharacters(domain)) return false;
  const trimmed = domain.trim().toLowerCase();
  if (trimmed.length === 0 || trimmed.length > 253) return false;
  if (trimmed.includes('..') || trimmed.includes('.-') || trimmed.includes('-.')) return false;
  return DOMAIN_PATTERN.test(trimmed);
}

export function normalizeDomain(domain: string): string {
  return domain.trim().toLowerCase().replace(/\.$/, '');
}

// ── DNS resolution helpers (injected resolver, honest errors) ──────

export class InvalidDomainError extends Error {
  constructor(domain: string) {
    super(`Invalid domain name: "${domain}"`);
    this.name = 'InvalidDomainError';
  }
}

/** Errors meaning "the name exists but has no such record" (or the
 *  name does not exist at all) — an observation, not a failure. */
function isNoRecordError(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code;
  return code === 'ENOTFOUND' || code === 'ENODATA';
}

function errorReason(error: unknown): string {
  const code = (error as { code?: string } | null)?.code;
  const message = error instanceof Error ? error.message : String(error);
  return code ? `${code}: ${message}` : message;
}

interface TxtLookup {
  records: string[] | null;
  error: string | null;
}

/**
 * Look up TXT records through the injected resolver. Returns
 * { records } on success (possibly empty), { records: null } when the
 * answer is "no such record", and an error string for real failures.
 */
async function lookupTxt(resolver: DnsResolver, name: string): Promise<TxtLookup> {
  try {
    const chunks = await resolver.resolveTxt(name);
    return { records: chunks.map((record) => record.join('')), error: null };
  } catch (error) {
    if (isNoRecordError(error)) {
      return { records: null, error: null };
    }
    return { records: null, error: errorReason(error) };
  }
}

// ── SPF ─────────────────────────────────────────────────────────────

/**
 * Parse an SPF record. Classification per RFC 7208 semantics:
 *   -all → hardfail, ~all → softfail, ?all → neutral, +all → pass.
 * A record with no `all` mechanism defaults to neutral (the RFC's
 * result when no mechanism matches) — the honest classification.
 */
export function parseSpfRecord(record: string): SpfResult {
  const tokens = record.trim().split(/\s+/);
  const mechanisms = tokens.slice(1);
  const allToken = mechanisms.find((m) => /^[-~+?]all$/.test(m));
  let allQualifier: string | undefined;
  let status: DomainAuthStatus;

  if (allToken === '-all') {
    allQualifier = '-all';
    status = 'hardfail';
  } else if (allToken === '~all') {
    allQualifier = '~all';
    status = 'softfail';
  } else if (allToken === '?all') {
    allQualifier = '?all';
    status = 'neutral';
  } else if (allToken === '+all') {
    allQualifier = '+all';
    status = 'pass';
  } else {
    // No all-mechanism: unmatched senders default to neutral per RFC 7208.
    status = 'neutral';
  }

  return {
    status,
    record,
    ...(allQualifier ? { allQualifier } : {}),
    mechanisms,
    ...(allQualifier
      ? {}
      : { note: 'No "all" mechanism published — unmatched senders evaluate to neutral per RFC 7208.' }),
  };
}

// ── DMARC ───────────────────────────────────────────────────────────

/** Parse a DMARC record's p= / pct= / rua= tags (best effort, honest). */
export function parseDmarcRecord(record: string): DmarcResult {
  const result: DmarcResult = { status: 'pass', record };
  const tags = new Map<string, string>();
  for (const part of record.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    tags.set(trimmed.slice(0, eq).toLowerCase(), trimmed.slice(eq + 1).trim());
  }

  const policy = tags.get('p');
  if (policy && ['none', 'quarantine', 'reject'].includes(policy)) {
    result.policy = policy;
  } else {
    result.note = policy
      ? `Unexpected DMARC policy value "${policy}" — reported verbatim, not interpreted.`
      : 'No p= tag found in the DMARC record — policy unknown.';
  }

  const pct = tags.get('pct');
  if (pct !== undefined) {
    const parsed = Number(pct);
    if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 100) {
      result.pct = parsed;
    } else {
      result.note = (result.note ? `${result.note} ` : '') + `Unparseable pct= value "${pct}" ignored.`;
    }
  }

  const rua = tags.get('rua');
  if (rua) result.rua = rua;

  return result;
}

// ── DKIM ───────────────────────────────────────────────────────────

function looksLikeDkimRecord(record: string): boolean {
  return record.includes('v=DKIM1') || /(^|;)\s*p=/.test(record);
}

// ── Main check ─────────────────────────────────────────────────────

export interface CheckDomainAuthOptions {
  /** Injected DNS resolver (required in production: node dns.promises.Resolver). */
  resolver: DnsResolver;
  /** Extra selectors to check in addition to the documented defaults. */
  selectors?: string[];
}

/**
 * Check SPF / DKIM / DMARC visibility for one domain via the injected
 * resolver. Never performs network I/O itself — all DNS goes through
 * `options.resolver`.
 */
export async function checkDomainAuth(
  domain: string,
  options: CheckDomainAuthOptions
): Promise<DomainAuthResult> {
  // Normalize (trim, lowercase, strip one trailing root dot), then
  // validate — validation happens BEFORE any DNS lookup, so hostile
  // input (including control characters) never reaches the resolver.
  if (typeof domain !== 'string' || hasHostileCharacters(domain)) {
    throw new InvalidDomainError(String(domain));
  }
  const normalized = normalizeDomain(domain);
  if (!isValidDomainName(normalized)) {
    throw new InvalidDomainError(domain);
  }
  const resolver = options.resolver;

  // ── SPF (TXT at the domain apex) ────────────────────────────────
  let spf: SpfResult;
  const spfLookup = await lookupTxt(resolver, normalized);
  if (spfLookup.error) {
    spf = {
      status: 'unknown',
      note: `SPF lookup failed (${spfLookup.error}) — DNS error, never guessed.`,
    };
  } else {
    const spfRecord = (spfLookup.records ?? []).find((record) => record.startsWith('v=spf1'));
    if (spfRecord) {
      spf = parseSpfRecord(spfRecord);
    } else if (spfLookup.records === null) {
      spf = { status: 'missing', note: 'No TXT records found for the domain — no SPF record published.' };
    } else {
      spf = {
        status: 'missing',
        note: 'The domain publishes TXT records but none is an SPF record (v=spf1).',
      };
    }
  }

  // ── DKIM (TXT at <selector>._domainkey.<domain>, best-effort) ───
  const selectors = Array.from(
    new Set([
      ...DEFAULT_DKIM_SELECTORS,
      ...(options.selectors ?? []).map((selector) => selector.trim().toLowerCase()).filter(Boolean),
    ])
  );
  const selectorsFound: string[] = [];
  let dkimLookupError: string | null = null;
  for (const selector of selectors) {
    const lookup = await lookupTxt(resolver, `${selector}._domainkey.${normalized}`);
    if (lookup.error) {
      // Real DNS failure on one selector — record it, keep checking others.
      dkimLookupError = lookup.error;
      continue;
    }
    if ((lookup.records ?? []).some((record) => looksLikeDkimRecord(record))) {
      selectorsFound.push(selector);
    }
  }
  const dkim: DkimResult =
    selectorsFound.length > 0
      ? { status: 'pass', selectorsFound }
      : {
          status: 'none_found',
          selectorsFound: [],
          note: `None of the ${selectors.length} checked selectors (${selectors.join(', ')}) matched${
            dkimLookupError ? `; at least one lookup errored (${dkimLookupError})` : ''
          }. Absence of a KNOWN selector is not proof that no DKIM is published.`,
        };

  // ── DMARC (TXT at _dmarc.<domain>) ─────────────────────────────
  let dmarc: DmarcResult;
  const dmarcLookup = await lookupTxt(resolver, `_dmarc.${normalized}`);
  if (dmarcLookup.error) {
    dmarc = {
      status: 'unknown',
      note: `DMARC lookup failed (${dmarcLookup.error}) — DNS error, never guessed.`,
    };
  } else {
    const dmarcRecord = (dmarcLookup.records ?? []).find((record) =>
      record.trim().toLowerCase().startsWith('v=dmarc1')
    );
    if (dmarcRecord) {
      dmarc = parseDmarcRecord(dmarcRecord);
    } else {
      dmarc = { status: 'missing', note: 'No DMARC record published (v=DMARC1 at _dmarc.<domain>).' };
    }
  }

  return {
    domain: normalized,
    spf,
    dkim,
    dmarc,
    checkedAt: new Date().toISOString(),
    resolverNote: `TXT lookups via injected resolver for ${normalized}. ${VISIBILITY_DISCLAIMER}`,
  };
}

// ── Batch health ────────────────────────────────────────────────────

export type GetSenderDomainsHealthOptions = CheckDomainAuthOptions;

/**
 * Batch-check multiple domains and summarize status counts. Invalid
 * domains are reported as 'unknown' results with an honest note
 * (rejected input is surfaced, never silently dropped).
 */
export async function getSenderDomainsHealth(
  domains: string[],
  options: GetSenderDomainsHealthOptions
): Promise<SenderDomainsHealth> {
  const results: DomainAuthResult[] = [];
  for (const domain of domains) {
    const rawInput = typeof domain === 'string' ? domain : '';
    const normalizedInput = normalizeDomain(rawInput);
    if (!rawInput || hasHostileCharacters(rawInput) || !isValidDomainName(normalizedInput)) {
      results.push({
        domain: String(domain),
        spf: { status: 'unknown', note: 'Input rejected — not a valid domain name, no lookup performed.' },
        dkim: {
          status: 'unknown',
          selectorsFound: [],
          note: 'Input rejected — not a valid domain name, no lookup performed.',
        },
        dmarc: { status: 'unknown', note: 'Input rejected — not a valid domain name, no lookup performed.' },
        checkedAt: new Date().toISOString(),
        resolverNote: `Invalid domain input "${String(domain)}" — rejected before any DNS lookup. ${VISIBILITY_DISCLAIMER}`,
      });
      continue;
    }
    results.push(await checkDomainAuth(domain, options));
  }

  const countBy = (key: 'spf' | 'dkim' | 'dmarc'): Record<string, number> => {
    const counts: Record<string, number> = {};
    for (const result of results) {
      const status = result[key].status;
      counts[status] = (counts[status] ?? 0) + 1;
    }
    // Stable key order.
    return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
  };

  return {
    results,
    summary: {
      total: results.length,
      spf: countBy('spf'),
      dkim: countBy('dkim'),
      dmarc: countBy('dmarc'),
      note: VISIBILITY_DISCLAIMER,
    },
  };
}
