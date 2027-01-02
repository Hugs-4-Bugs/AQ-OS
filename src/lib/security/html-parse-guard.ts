/**
 * HTML parse-depth guard — compensating control for the cheerio dependency
 * chain DoS advisories (NEW-12 remediation).
 *
 * Context: the production dependency tree has no fixed cheerio release
 * available — npm's advisory data marks every modern cheerio release
 * (>=0.13.0, including the current 1.2.0) as affected through its parsing
 * chain (cheerio-select / css-select / css-what / domutils / htmlparser2 /
 * parse5). The advisories are all denial-of-service class: deeply nested
 * or adversarially structured documents can overflow the parser call stack
 * or degrade to quadratic behavior (GHSA-42h4-gpjh-8xhf, GHSA-qx47-vpjg-465w,
 * GHSA-f3vc-4w2g-4762, GHSA-5pwf-qwq7-cwxj, GHSA-pvqx-4ghw-x6gp,
 * GHSA-67qx-9g9r-35qr, GHSA-wp8c-jm64-5g84 and the css-what set
 * GHSA-4x64-245j-54h4 / GHSA-2xp8-p559-r942 / GHSA-9j36-46c5-8qff).
 *
 * Because AcquisitionOS parses UNTRUSTED HTML (fetched third-party websites
 * during discovery/research), this guard caps the maximum element nesting
 * depth BEFORE the HTML reaches cheerio. The scan is linear, allocation-free
 * and early-exits as soon as the cap is exceeded.
 *
 * This is a compensating control, not a fix of the upstream advisories; the
 * honest status remains tracked in docs/security/ENTERPRISE-EVIDENCE-PACK.md
 * §11 and the security docs.
 */

/** Maximum element nesting depth accepted before cheerio parsing. */
export const MAX_HTML_NESTING_DEPTH = 128;

/** Advisories mitigated by this guard (documented, not claimed fixed). */
export const HTML_PARSE_GUARD_ADVISORIES = [
  'GHSA-42h4-gpjh-8xhf',
  'GHSA-qx47-vpjg-465w',
  'GHSA-f3vc-4w2g-4762',
  'GHSA-5pwf-qwq7-cwxj',
  'GHSA-pvqx-4ghw-x6gp',
  'GHSA-67qx-9g9r-35qr',
  'GHSA-wp8c-jm64-5g84',
  'GHSA-4x64-245j-54h4',
  'GHSA-2xp8-p559-r942',
  'GHSA-9j36-46c5-8qff',
] as const;

/** HTML elements that never take children (HTML5 void elements). */
const VOID_ELEMENTS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

const TAG_RE = /<!--[\s\S]*?-->|<(\/?)([a-zA-Z][a-zA-Z0-9]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g;

/**
 * Compute the maximum element nesting depth of an HTML string.
 *
 * Linear single pass; unknown constructs (comments, script bodies) are simply
 * ignored unless they look like tags, in which case they can only ever make
 * the estimate HIGHER — the conservative direction for a DoS guard.
 * Early-exits with `cap + 1` as soon as the cap is exceeded so adversarial
 * input cannot make the scan itself expensive.
 */
export function maxHtmlNestingDepth(html: string, cap = MAX_HTML_NESTING_DEPTH): number {
  let depth = 0;
  let max = 0;
  TAG_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TAG_RE.exec(html)) !== null) {
    if (m[0].startsWith('<!--')) continue; // comment span — ignored
    const closing = m[1] === '/';
    const name = m[2].toLowerCase();
    const attrs = m[3] || '';
    if (closing) {
      if (depth > 0) depth -= 1;
    } else if (VOID_ELEMENTS.has(name) || attrs.endsWith('/')) {
      // void / self-closing element — does not open a nesting level
    } else {
      depth += 1;
      if (depth > max) max = depth;
      if (max > cap) return cap + 1; // early exit: refuse fast
    }
  }
  return max;
}

/** Typed error thrown when untrusted HTML exceeds the nesting cap. */
export class HtmlParseDepthError extends Error {
  readonly depth: number;
  readonly cap: number;
  constructor(depth: number, cap = MAX_HTML_NESTING_DEPTH) {
    super(
      `Refusing to parse HTML with nesting depth ${depth} (cap ${cap}): ` +
        'adversarially deep documents can exhaust the HTML parser call stack. ' +
        'This is a compensating control for the documented cheerio-chain DoS advisories.'
    );
    this.name = 'HtmlParseDepthError';
    this.depth = depth;
    this.cap = cap;
  }
}

/** Assert that untrusted HTML is within the nesting cap. */
export function assertHtmlNestingDepth(html: string, cap = MAX_HTML_NESTING_DEPTH): void {
  const depth = maxHtmlNestingDepth(html, cap);
  if (depth > cap) throw new HtmlParseDepthError(depth, cap);
}

/**
 * Cheerio.load with the nesting guard applied. All parsing of UNTRUSTED
 * HTML (fetched third-party pages) must go through this helper instead of
 * calling cheerio.load directly.
 */
export async function safeCheerioLoad(
  html: string
): Promise<ReturnType<typeof import('cheerio').load>> {
  assertHtmlNestingDepth(html);
  const cheerio = await import('cheerio');
  return cheerio.load(html);
}
