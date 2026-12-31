/**
 * NEW-12 security remediation — HTML parse-depth guard tests.
 *
 * Compensating control for the cheerio-chain DoS advisories (no fixed
 * upstream release exists): adversarially nested HTML must be refused
 * BEFORE cheerio parses it, and normal HTML must parse unchanged.
 */
import { describe, it, expect } from 'vitest';
import {
  MAX_HTML_NESTING_DEPTH,
  HTML_PARSE_GUARD_ADVISORIES,
  maxHtmlNestingDepth,
  assertHtmlNestingDepth,
  HtmlParseDepthError,
  safeCheerioLoad,
} from '@/lib/security/html-parse-guard';

const deepHtml = (n: number): string => '<div>'.repeat(n);

const flatPage = `<!DOCTYPE html>
<html><head><title>Acme Dental</title>
<meta name="description" content="Family dentistry"></head>
<body><header><nav><a href="/x">Home</a></nav></header>
<main><section><div class="card"><p>Hello <b>world</b></p></div></section></main>
<footer><img src="/logo.png" alt=""><br><input type="text"></footer></body></html>`;

describe('html-parse-guard — depth computation', () => {
  it('returns 0 for empty and plain text', () => {
    expect(maxHtmlNestingDepth('')).toBe(0);
    expect(maxHtmlNestingDepth('just text, no tags')).toBe(0);
  });

  it('computes simple nesting', () => {
    expect(maxHtmlNestingDepth('<div><span></span></div>')).toBe(2);
    expect(maxHtmlNestingDepth('<div><div><div></div></div></div>')).toBe(3);
  });

  it('void and self-closing elements do not open depth', () => {
    expect(maxHtmlNestingDepth('<br><img src="x"><hr><input>')).toBe(0);
    expect(maxHtmlNestingDepth('<div/><span/>')).toBe(0);
  });

  it('closing tags without a matching open do not underflow', () => {
    expect(maxHtmlNestingDepth('</div></div><div>')).toBe(1);
  });

  it('comments and text are ignored', () => {
    expect(maxHtmlNestingDepth('<!-- <div><div> -->x')).toBe(0);
  });

  it('attributes containing > do not break tag detection', () => {
    expect(maxHtmlNestingDepth('<div data-x="a>b"><span></span></div>')).toBe(2);
  });

  it('early-exits with cap+1 on adversarial input (fast refusal)', () => {
    const pathological = deepHtml(50_000);
    const result = maxHtmlNestingDepth(pathological);
    expect(result).toBe(MAX_HTML_NESTING_DEPTH + 1);
  });

  it('normalizes a realistic flat page to a small depth', () => {
    expect(maxHtmlNestingDepth(flatPage)).toBeLessThan(10);
  });
});

describe('html-parse-guard — assert + error contract', () => {
  it('accepts HTML within the cap', () => {
    expect(() => assertHtmlNestingDepth(flatPage)).not.toThrow();
    expect(() => assertHtmlNestingDepth(deepHtml(100))).not.toThrow();
  });

  it('throws HtmlParseDepthError beyond the cap with honest details', () => {
    try {
      assertHtmlNestingDepth(deepHtml(MAX_HTML_NESTING_DEPTH + 1));
      throw new Error('expected HtmlParseDepthError');
    } catch (err) {
      expect(err).toBeInstanceOf(HtmlParseDepthError);
      const e = err as HtmlParseDepthError;
      expect(e.depth).toBeGreaterThan(MAX_HTML_NESTING_DEPTH);
      expect(e.cap).toBe(MAX_HTML_NESTING_DEPTH);
      expect(e.message).toContain('compensating control');
      expect(e.name).toBe('HtmlParseDepthError');
    }
  });

  it('documented advisory list is present and non-empty', () => {
    expect(HTML_PARSE_GUARD_ADVISORIES.length).toBeGreaterThan(5);
    for (const id of HTML_PARSE_GUARD_ADVISORIES) {
      expect(id).toMatch(/^GHSA-/);
    }
  });
});

describe('html-parse-guard — safeCheerioLoad', () => {
  it('parses normal HTML through cheerio unchanged', async () => {
    const $ = await safeCheerioLoad(flatPage);
    expect($('title').text()).toBe('Acme Dental');
    expect($('b').text()).toBe('world');
  });

  it('refuses adversarially nested HTML before cheerio parses it', async () => {
    await expect(safeCheerioLoad(deepHtml(MAX_HTML_NESTING_DEPTH + 5))).rejects.toBeInstanceOf(
      HtmlParseDepthError
    );
  });
});
