// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: i18n foundation (mandate §19)
//
// Verifies the MASTER-REQUIREMENTS §4.25 readiness legs for the
// agreed English/Hindi scope:
//   - translation coverage: en/hi catalogs have IDENTICAL key sets,
//     no blank translations → a mixed-language interface cannot ship
//   - locale resolution: cookie > Accept-Language > default
//   - locale formatting: date/time/number/currency/relative per locale
//   - direction handling: both agreed locales are LTR (RTL non-goal)
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect } from 'vitest';
import {
  SUPPORTED_LOCALES,
  DEFAULT_LOCALE,
  LOCALE_COOKIE,
  LOCALE_DIRECTION,
  LOCALE_LABELS,
  isSupportedLocale,
  toSupportedLocale,
  resolveLocale,
  getDirection,
  INTL_TAG,
  CATALOGS,
  t,
  getMessages,
  interpolate,
  catalogParityIssues,
  hasBlankTranslations,
  formatDate,
  formatDateTime,
  formatTime,
  formatNumber,
  formatCurrency,
  formatCompactNumber,
  formatRelativeTime,
} from '@/lib/i18n';

// ─── Translation coverage (the "no mixed-language interface" guard) ───

describe('catalog parity', () => {
  it('every locale has exactly the same key set as the default catalog', () => {
    expect(catalogParityIssues()).toEqual([]);
  });

  it('no catalog entry is blank or whitespace-only', () => {
    for (const locale of SUPPORTED_LOCALES) {
      expect(hasBlankTranslations(locale)).toEqual([]);
    }
  });

  it('both agreed locales are registered (en, hi) — no invented languages', () => {
    expect([...SUPPORTED_LOCALES].sort()).toEqual(['en', 'hi']);
  });

  it('the hi catalog actually contains Devanagari translations (not English copies)', () => {
    const hi = CATALOGS.hi;
    // Translated chrome strings must contain Devanagari codepoints.
    const devanagari = /[\u0900-\u097F]/;
    const sampleKeys = ['nav.settings', 'action.save', 'status.loading'] as const;
    for (const key of sampleKeys) {
      expect(devanagari.test(hi[key])).toBe(true);
    }
  });

  it('every key returns a non-empty string from every locale', () => {
    for (const locale of SUPPORTED_LOCALES) {
      for (const key of Object.keys(CATALOGS.en)) {
        const value = t(key as never, locale);
        expect(typeof value).toBe('string');
        expect(value.trim().length).toBeGreaterThan(0);
      }
    }
  });
});

// ─── t() and interpolation ───

describe('t()', () => {
  it('returns the English string by default', () => {
    expect(t('nav.settings')).toBe('Settings');
  });

  it('returns the Hindi string for hi', () => {
    expect(t('nav.settings', 'hi')).toBe('सेटिंग्स');
  });

  it('interpolates placeholders', () => {
    expect(t('status.savedAt', 'en', { time: '12:00' })).toBe('Saved at 12:00');
    expect(t('status.errorAnnouncement', 'hi', { message: 'नेटवर्क' })).toBe('त्रुटि: नेटवर्क');
  });

  it('leaves unknown placeholders intact rather than rendering "undefined"', () => {
    expect(interpolate('Saved at {time}', {})).toBe('Saved at {time}');
  });

  it('falls back to the default locale for an unknown key (safety net)', () => {
    const missing = 'nav.does-not-exist' as never;
    // @ts-expect-line — deliberate runtime-safety probe
    expect(t(missing, 'hi')).toBe(t(missing, 'en'));
  });

  it('getMessages returns the complete catalog per locale', () => {
    expect(Object.keys(getMessages('hi'))).toEqual(Object.keys(getMessages('en')));
  });
});

// ─── Locale resolution ───

describe('resolveLocale', () => {
  it('cookie wins when present', () => {
    expect(resolveLocale({ cookieValue: 'hi', acceptLanguageHeader: 'en' })).toBe('hi');
  });

  it('falls back to Accept-Language tag order when no cookie', () => {
    expect(resolveLocale({ acceptLanguageHeader: 'fr, hi-IN;q=0.9, en;q=0.8' })).toBe('hi');
  });

  it('first tag decides when supported', () => {
    expect(resolveLocale({ acceptLanguageHeader: 'en-GB, hi;q=0.9' })).toBe('en');
  });

  it('scans past unsupported tags', () => {
    expect(resolveLocale({ acceptLanguageHeader: 'fr, hi;q=0.9' })).toBe('hi');
  });

  it('defaults to English when nothing is supported/present', () => {
    expect(resolveLocale({})).toBe(DEFAULT_LOCALE);
    expect(resolveLocale({ acceptLanguageHeader: 'fr,de' })).toBe('en');
    expect(resolveLocale({ cookieValue: 'zz' })).toBe('en');
  });

  it('accepts case and region variants', () => {
    expect(toSupportedLocale('HI')).toBe('hi');
    expect(toSupportedLocale('hi-IN')).toBe('hi');
    expect(toSupportedLocale('EN-us')).toBe('en');
    expect(isSupportedLocale('hi')).toBe(true);
    expect(isSupportedLocale('fr')).toBe(false);
  });

  it('uses a dedicated cookie name and exposes labels/directions', () => {
    expect(LOCALE_COOKIE).toBe('aqos_locale');
    expect(LOCALE_LABELS.hi.native).toBe('हिन्दी');
    expect(LOCALE_DIRECTION.en).toBe('ltr');
  });
});

// ─── Direction ───

describe('direction handling', () => {
  it('both agreed locales are LTR (RTL is a documented non-goal)', () => {
    expect(getDirection('en')).toBe('ltr');
    expect(getDirection('hi')).toBe('ltr');
  });
});

// ─── Locale formatting ───

describe('formatDate / formatDateTime / formatTime', () => {
  const UTC = 'UTC';
  const date = new Date('2026-12-31T14:05:00Z');

  it('formats DD/MM/YYYY in en-IN', () => {
    expect(formatDate(date, 'en', UTC)).toBe('31/12/2026');
  });

  it('formats Hindi month names in hi-IN', () => {
    const formatted = formatDate(date, 'hi', UTC, { month: 'long' });
    expect(formatted).toContain('दिसंबर');
  });

  it('formats 24-hour times in both locales', () => {
    expect(formatTime(date, 'en', UTC)).toBe('14:05');
    expect(formatDateTime(date, 'hi', UTC)).toContain('14:05');
  });

  it('is deterministic for a fixed timezone', () => {
    expect(formatDateTime(date, 'en', 'Asia/Kolkata')).toBe(
      formatDate(date, 'en', 'Asia/Kolkata', { hour: '2-digit', minute: '2-digit', hour12: false }),
    );
  });

  it('accepts ISO strings and epoch numbers', () => {
    expect(formatDate('2026-12-31T14:05:00Z', 'en', UTC)).toBe(formatDate(date, 'en', UTC));
    expect(formatDate(date.getTime(), 'en', UTC)).toBe(formatDate(date, 'en', UTC));
  });
});

describe('formatNumber / formatCurrency / formatCompactNumber', () => {
  it('groups large numbers with the locale convention', () => {
    expect(formatNumber(123456789, 'en')).toBe('12,34,56,789'); // Indian grouping
    expect(formatNumber(123456789, 'hi')).toBe('12,34,56,789');
  });

  it('formats decimals', () => {
    expect(formatNumber(1234.5, 'en')).toBe('1,234.5');
  });

  it('formats INR currency in both locales', () => {
    expect(formatCurrency(1234.5, 'en')).toContain('₹');
    expect(formatCurrency(1234.5, 'hi')).toContain('₹');
  });

  it('compact notation is shorter and numeric', () => {
    const compact = formatCompactNumber(120000, 'hi');
    expect(compact.length).toBeLessThan('12,34,56,789'.length);
    expect(compact).toMatch(/[\d.]/);
  });
});

describe('formatRelativeTime', () => {
  const now = new Date('2026-12-31T12:00:00Z');

  it('picks the largest sensible unit in English', () => {
    expect(formatRelativeTime(new Date('2026-12-28T12:00:00Z'), 'en', now)).toBe('3 days ago');
    expect(formatRelativeTime(new Date('2026-12-31T11:00:00Z'), 'en', now)).toBe('1 hour ago');
  });

  it('produces Devanagari output for Hindi', () => {
    const formatted = formatRelativeTime(new Date('2026-12-28T12:00:00Z'), 'hi', now);
    expect(/[\u0900-\u097F]/.test(formatted)).toBe(true);
    expect(formatted).toContain('दिन');
  });

  it('handles future dates', () => {
    expect(formatRelativeTime(new Date('2026-12-31T12:00:30Z'), 'en', now)).toBe('in 30 seconds');
  });
});

// ─── INTL tag wiring ───

describe('INTL_TAG', () => {
  it('both locales use the India region (primary market)', () => {
    expect(INTL_TAG.en).toBe('en-IN');
    expect(INTL_TAG.hi).toBe('hi-IN');
  });
});
