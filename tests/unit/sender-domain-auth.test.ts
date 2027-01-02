// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: Sender Domain Auth Visibility (NEW-02)
// Covers: SPF parse matrix (pass/-all/~all/?all/+all/missing/no-all/
// DNS failure), DKIM multi-selector (found/not-found/mixed), DMARC
// parse (p/pct/rua + honest notes), DNS failures → unknown (never
// guessed), batch health summary, and injection-safe domain input.
// ZERO real network: every lookup goes through an injected fake
// resolver.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi } from 'vitest';
import {
  checkDomainAuth,
  getSenderDomainsHealth,
  parseSpfRecord,
  parseDmarcRecord,
  isValidDomainName,
  normalizeDomain,
  InvalidDomainError,
  DEFAULT_DKIM_SELECTORS,
  VISIBILITY_DISCLAIMER,
  type DnsResolver,
} from '@/lib/email/sender-domain-auth-service';

function dnsError(code: string): NodeJS.ErrnoException {
  const error = new Error(`${code} lookup failed`) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

/** Fake resolver: map of name → TXT chunks, or an Error to throw. */
function fakeResolver(map: Record<string, string[][] | Error>): DnsResolver & {
  resolveTxt: ReturnType<typeof vi.fn>;
} {
  return {
    resolveTxt: vi.fn(async (name: string): Promise<string[][]> => {
      const entry = map[name];
      if (entry === undefined) throw dnsError('ENOTFOUND');
      if (entry instanceof Error) throw entry;
      return entry;
    }),
  };
}

describe('SPF parsing matrix', () => {
  it('classifies -all as hardfail', () => {
    const result = parseSpfRecord('v=spf1 ip4:203.0.113.10 include:_spf.example.com -all');
    expect(result.status).toBe('hardfail');
    expect(result.allQualifier).toBe('-all');
    expect(result.mechanisms).toEqual(['ip4:203.0.113.10', 'include:_spf.example.com', '-all']);
  });

  it('classifies ~all as softfail', () => {
    expect(parseSpfRecord('v=spf1 ~all').status).toBe('softfail');
    expect(parseSpfRecord('v=spf1 ~all').allQualifier).toBe('~all');
  });

  it('classifies ?all as neutral', () => {
    expect(parseSpfRecord('v=spf1 ?all').status).toBe('neutral');
  });

  it('classifies +all as pass', () => {
    expect(parseSpfRecord('v=spf1 +all').status).toBe('pass');
    expect(parseSpfRecord('v=spf1 +all').allQualifier).toBe('+all');
  });

  it('a record with no all-mechanism evaluates to neutral per RFC 7208 (honest default)', () => {
    const result = parseSpfRecord('v=spf1 include:_spf.example.com');
    expect(result.status).toBe('neutral');
    expect(result.allQualifier).toBeUndefined();
    expect(result.note).toMatch(/neutral per RFC 7208/i);
  });

  it('keeps mechanisms and the record verbatim', () => {
    const result = parseSpfRecord('v=spf1 a mx ip4:1.2.3.4/24 -all');
    expect(result.record).toBe('v=spf1 a mx ip4:1.2.3.4/24 -all');
    expect(result.mechanisms).toEqual(['a', 'mx', 'ip4:1.2.3.4/24', '-all']);
  });
});

describe('DMARC parsing', () => {
  it('parses p=none with defaults (no pct/rua)', () => {
    const result = parseDmarcRecord('v=DMARC1; p=none');
    expect(result.status).toBe('pass');
    expect(result.policy).toBe('none');
    expect(result.pct).toBeUndefined();
    expect(result.rua).toBeUndefined();
  });

  it('parses p=quarantine with pct and rua', () => {
    const result = parseDmarcRecord('v=DMARC1; p=quarantine; pct=25; rua=mailto:agg@example.com');
    expect(result.policy).toBe('quarantine');
    expect(result.pct).toBe(25);
    expect(result.rua).toBe('mailto:agg@example.com');
  });

  it('parses p=reject', () => {
    expect(parseDmarcRecord('v=DMARC1; p=reject').policy).toBe('reject');
  });

  it('surfaces unparseable pct honestly instead of guessing', () => {
    const result = parseDmarcRecord('v=DMARC1; p=none; pct=banana');
    expect(result.policy).toBe('none');
    expect(result.pct).toBeUndefined();
    expect(result.note).toMatch(/banana/i);
  });

  it('surfaces an unexpected policy value verbatim', () => {
    const result = parseDmarcRecord('v=DMARC1; p=weird');
    expect(result.policy).toBeUndefined();
    expect(result.note).toMatch(/weird/i);
  });

  it('a record without a p= tag gets an honest note', () => {
    const result = parseDmarcRecord('v=DMARC1');
    expect(result.note).toMatch(/no p= tag/i);
  });
});

describe('checkDomainAuth via injected resolver (no real network)', () => {
  it('finds SPF softfail, DKIM on a known selector, and DMARC reject', async () => {
    const resolver = fakeResolver({
      'example.com': [['v=spf1 include:spf.example.net ~all']],
      'google._domainkey.example.com': [['v=DKIM1; k=rsa; p=MIIBIjANBgkq']],
      '_dmarc.example.com': [['v=DMARC1; p=reject; rua=mailto:dmarc@example.com']],
    });
    const result = await checkDomainAuth('example.com', { resolver });

    expect(result.domain).toBe('example.com');
    expect(result.spf.status).toBe('softfail');
    expect(result.spf.allQualifier).toBe('~all');
    expect(result.dkim.status).toBe('pass');
    expect(result.dkim.selectorsFound).toEqual(['google']);
    expect(result.dmarc.status).toBe('pass');
    expect(result.dmarc.policy).toBe('reject');
    expect(result.dmarc.rua).toBe('mailto:dmarc@example.com');
    expect(typeof result.checkedAt).toBe('string');
  });

  it('detects DKIM records that only carry a p= tag (no v=DKIM1)', async () => {
    const resolver = fakeResolver({
      'k1._domainkey.example.com': [['p=QXYx']],
    });
    const result = await checkDomainAuth('example.com', { resolver });
    expect(result.dkim.status).toBe('pass');
    expect(result.dkim.selectorsFound).toEqual(['k1']);
  });

  it('checks the documented default selectors plus caller-provided ones', async () => {
    const resolver = fakeResolver({
      's1024._domainkey.example.com': [['v=DKIM1; p=AAA']],
    });
    const result = await checkDomainAuth('example.com', {
      resolver,
      selectors: ['s1024'],
    });
    const lookedUp = resolver.resolveTxt.mock.calls.map((call) => call[0]);
    expect(lookedUp).toContain('default._domainkey.example.com');
    expect(lookedUp).toContain('google._domainkey.example.com');
    expect(lookedUp).toContain('k1._domainkey.example.com');
    expect(lookedUp).toContain('s1024._domainkey.example.com');
    expect(lookedUp).toContain('example.com');
    expect(lookedUp).toContain('_dmarc.example.com');
    expect(DEFAULT_DKIM_SELECTORS).toEqual(['default', 'google', 's1', 'k1', 'dkim', 'mail']);
    expect(result.dkim.selectorsFound).toEqual(['s1024']);
  });

  it('DKIM none_found is honest: absence of KNOWN selectors is not proof of no DKIM', async () => {
    const resolver = fakeResolver({});
    const result = await checkDomainAuth('example.com', { resolver });
    expect(result.dkim.status).toBe('none_found');
    expect(result.dkim.selectorsFound).toEqual([]);
    expect(result.dkim.note).toMatch(/not proof/i);
  });

  it('SPF missing when TXT exists but no record starts with v=spf1', async () => {
    const resolver = fakeResolver({
      'example.com': [['google-site-verification=abc123']],
    });
    const result = await checkDomainAuth('example.com', { resolver });
    expect(result.spf.status).toBe('missing');
    expect(result.spf.note).toMatch(/none is an SPF record/i);
  });

  it('SPF + DMARC missing when the domain has no TXT records at all', async () => {
    const resolver = fakeResolver({});
    const result = await checkDomainAuth('example.com', { resolver });
    expect(result.spf.status).toBe('missing');
    expect(result.dmarc.status).toBe('missing');
    expect(result.dmarc.note).toMatch(/No DMARC record published/i);
  });

  it('DNS timeouts are reported as unknown with the reason — never guessed', async () => {
    const resolver = fakeResolver({
      'example.com': dnsError('ETIMEDOUT'),
      '_dmarc.example.com': dnsError('ESERVFAIL'),
    });
    const result = await checkDomainAuth('example.com', { resolver });
    expect(result.spf.status).toBe('unknown');
    expect(result.spf.note).toMatch(/ETIMEDOUT/);
    expect(result.dmarc.status).toBe('unknown');
    expect(result.dmarc.note).toMatch(/ESERVFAIL/);
  });

  it('a DKIM selector lookup error is recorded without failing the other selectors', async () => {
    const resolver = fakeResolver({
      'default._domainkey.example.com': dnsError('ETIMEDOUT'),
      'google._domainkey.example.com': [['v=DKIM1; p=BBB']],
    });
    const result = await checkDomainAuth('example.com', { resolver });
    expect(result.dkim.status).toBe('pass');
    expect(result.dkim.selectorsFound).toEqual(['google']);
  });

  it('resolverNote states visibility-not-certification and that warmup is not implemented', async () => {
    const resolver = fakeResolver({});
    const result = await checkDomainAuth('example.com', { resolver });
    expect(result.resolverNote).toMatch(/visibility/i);
    expect(result.resolverNote).toMatch(/warmup is NOT implemented/i);
    expect(VISIBILITY_DISCLAIMER).toMatch(/not proof of inbox ownership/i);
  });

  it('normalizes case and trailing dots before lookup', async () => {
    const resolver = fakeResolver({
      'example.com': [['v=spf1 -all']],
    });
    const result = await checkDomainAuth('EXAMPLE.COM.', { resolver });
    expect(result.domain).toBe('example.com');
    expect(result.spf.status).toBe('hardfail');
  });
});

describe('getSenderDomainsHealth (batch + summary)', () => {
  it('summarizes status counts across domains', async () => {
    const resolver = fakeResolver({
      'good.example.com': [
        ['v=spf1 include:spf.good.example -all'],
      ],
      'google._domainkey.good.example.com': [['v=DKIM1; p=AAA']],
      '_dmarc.good.example.com': [['v=DMARC1; p=reject']],
      'weak.example.com': [['v=spf1 ~all']],
    });
    const health = await getSenderDomainsHealth(['good.example.com', 'weak.example.com'], { resolver });

    expect(health.results).toHaveLength(2);
    expect(health.summary.total).toBe(2);
    expect(health.summary.spf).toEqual({ hardfail: 1, softfail: 1 });
    expect(health.summary.dkim).toEqual({ none_found: 1, pass: 1 });
    expect(health.summary.dmarc).toEqual({ missing: 1, pass: 1 });
    expect(health.summary.note).toBe(VISIBILITY_DISCLAIMER);
  });

  it('invalid domains surface as unknown entries (never silently dropped)', async () => {
    const resolver = fakeResolver({});
    const health = await getSenderDomainsHealth(['bad domain.example.com', 'good.example.com'], { resolver });
    expect(health.results).toHaveLength(2);
    expect(health.results[0].spf.status).toBe('unknown');
    expect(health.results[0].dkim.status).toBe('unknown');
    expect(health.results[0].dmarc.status).toBe('unknown');
    expect(health.results[0].resolverNote).toMatch(/rejected/i);
    expect(health.summary.spf.unknown).toBe(1);
    // No DNS lookup was attempted for the invalid domain.
    expect(resolver.resolveTxt).not.toHaveBeenCalledWith('bad domain.example.com');
  });
});

describe('injection-safe domain input', () => {
  it('accepts plain LDH domains', () => {
    expect(isValidDomainName('example.com')).toBe(true);
    expect(isValidDomainName('sub.example.co.uk')).toBe(true);
    expect(isValidDomainName('a-b.example.com')).toBe(true);
    expect(isValidDomainName('x.example.com')).toBe(true);
  });

  it.each([
    '',
    '   ',
    'example',
    'example.com/',
    'exa mple.com',
    'example.com; DROP TABLE domains',
    "example.com' OR '1'='1",
    'under_score.example.com',
    '-example.com',
    'example.com-',
    '.example.com',
    'example..com',
    'example.com.',
    'example.com\n',
    'example.com\x00',
    `${'a'.repeat(64)}.com`, // label longer than 63 chars
    `${'a'.repeat(250)}.com`, // total length over 253
  ])('rejects invalid domain %j', (domain) => {
    expect(isValidDomainName(domain)).toBe(false);
  });

  it('checkDomainAuth throws InvalidDomainError for hostile input before any lookup', async () => {
    const resolver = fakeResolver({});
    await expect(
      checkDomainAuth('example.com/../../etc/passwd', { resolver })
    ).rejects.toBeInstanceOf(InvalidDomainError);
    await expect(checkDomainAuth('a b', { resolver })).rejects.toBeInstanceOf(InvalidDomainError);
    expect(resolver.resolveTxt).not.toHaveBeenCalled();
  });

  it('normalizeDomain lowercases and strips the root dot', () => {
    expect(normalizeDomain('EXAMPLE.Com.')).toBe('example.com');
  });
});
