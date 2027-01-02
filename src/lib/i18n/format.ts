// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Locale-aware formatting (mandate §19)
//
// Verifies the "locale formatting, date/time handling" leg of the
// MASTER-REQUIREMENTS §4.25 i18n readiness statement. All helpers use
// the platform Intl runtime (no new dependencies) and are deterministic
// given an explicit timezone.
// ═══════════════════════════════════════════════════════════════════

import { INTL_TAG, type SupportedLocale } from './config';

export type FormatLocale = SupportedLocale;

function tag(locale: FormatLocale): string {
  return INTL_TAG[locale];
}

/**
 * Format a date in the locale's convention (en-IN: DD/MM/YYYY).
 * Timezone MUST be passed for deterministic output (callers pass the
 * user's timezone; tests pass a fixed one).
 */
export function formatDate(
  date: Date | number | string,
  locale: FormatLocale,
  timezone: string,
  options?: Intl.DateTimeFormatOptions,
): string {
  const d = date instanceof Date ? date : new Date(date);
  return new Intl.DateTimeFormat(tag(locale), {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    timeZone: timezone,
    ...options,
  }).format(d);
}

/** Date + time (24h in en-IN/hi-IN by default). */
export function formatDateTime(
  date: Date | number | string,
  locale: FormatLocale,
  timezone: string,
  options?: Intl.DateTimeFormatOptions,
): string {
  return formatDate(date, locale, timezone, {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    ...options,
  });
}

/** Time only (no date part). */
export function formatTime(
  date: Date | number | string,
  locale: FormatLocale,
  timezone: string,
): string {
  const d = date instanceof Date ? date : new Date(date);
  return new Intl.DateTimeFormat(tag(locale), {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: timezone,
  }).format(d);
}

/**
 * Format a number with the locale's digits and grouping.
 * Hindi (hi-IN) uses the 1,00,000 lakh grouping — this is the
 * verified difference from en-IN grouping.
 */
export function formatNumber(value: number, locale: FormatLocale, options?: Intl.NumberFormatOptions): string {
  return new Intl.NumberFormat(tag(locale), options).format(value);
}

/** Format an amount in the given currency (INR by default). */
export function formatCurrency(
  value: number,
  locale: FormatLocale,
  currency: string = 'INR',
): string {
  return new Intl.NumberFormat(tag(locale), {
    style: 'currency',
    currency,
    maximumFractionDigits: 2,
  }).format(value);
}

/** Compact notation (1.2L in hi/en-IN for 120000) for dashboard widgets. */
export function formatCompactNumber(value: number, locale: FormatLocale): string {
  return new Intl.NumberFormat(tag(locale), {
    notation: 'compact',
    compactDisplay: 'short',
    maximumFractionDigits: 1,
  }).format(value);
}

/**
 * Locale-aware relative time ("3 days ago" / "3 दिन पहले").
 * Use for activity feeds and timestamps.
 */
export function formatRelativeTime(
  target: Date | number,
  locale: FormatLocale,
  now: Date | number = Date.now(),
): string {
  const t = target instanceof Date ? target.getTime() : target;
  const n = now instanceof Date ? now.getTime() : now;
  const diffSeconds = Math.round((t - n) / 1000);
  const abs = Math.abs(diffSeconds);
  // Pick the largest sensible unit.
  const units: Array<[Intl.RelativeTimeFormatUnit, number]> = [
    ['year', 60 * 60 * 24 * 365],
    ['month', 60 * 60 * 24 * 30],
    ['day', 60 * 60 * 24],
    ['hour', 60 * 60],
    ['minute', 60],
    ['second', 1],
  ];
  let unit: Intl.RelativeTimeFormatUnit = 'second';
  let value = diffSeconds;
  for (const [u, secs] of units) {
    if (abs >= secs) {
      unit = u;
      value = Math.round(diffSeconds / secs);
      break;
    }
  }
  return new Intl.RelativeTimeFormat(tag(locale), { numeric: 'auto' }).format(value, unit);
}
