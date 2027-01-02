// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — i18n Locale Configuration (mandate §19)
//
// Product scope (docs/product/MASTER-REQUIREMENTS.md §4.25): English
// and Hindi are the agreed locales; "full English/Hindi or multilingual
// UI support remains planned until translation coverage, locale
// formatting, date/time handling and RTL/accessibility (where relevant)
// are verified."
//
// This module provides the verified FOUNDATION: the locale registry,
// direction handling, and the resolution rules. UI wiring (which
// surfaces ship Hindi) remains a pending product-owner decision — this
// module deliberately does NOT flip any UI strings by itself, so no
// mixed-language interface can be introduced accidentally.
//
// Both agreed locales are LEFT-TO-RIGHT. RTL is a non-goal for them;
// the direction type exists so the check is explicit and a future RTL
// locale cannot be added silently without addressing layout mirroring.
// ═══════════════════════════════════════════════════════════════════

/** Locale identifiers supported by the product (agreed scope: en, hi). */
export const SUPPORTED_LOCALES = ['en', 'hi'] as const;

export type SupportedLocale = (typeof SUPPORTED_LOCALES)[number];

/** The default/fallback locale when none can be resolved. */
export const DEFAULT_LOCALE: SupportedLocale = 'en';

/** Cookie used to persist the user's chosen locale. */
export const LOCALE_COOKIE = 'aqos_locale';

/** Text direction per locale. Both agreed locales are LTR. */
export const LOCALE_DIRECTION: Readonly<Record<SupportedLocale, 'ltr' | 'rtl'>> = {
  en: 'ltr',
  hi: 'ltr',
};

/** Human-readable language names (used by the language picker UI). */
export const LOCALE_LABELS: Readonly<Record<SupportedLocale, { native: string; english: string }>> = {
  en: { native: 'English', english: 'English' },
  hi: { native: 'हिन्दी', english: 'Hindi' },
};

export function isSupportedLocale(value: string): value is SupportedLocale {
  return (SUPPORTED_LOCALES as readonly string[]).includes(value);
}

/**
 * Coerce any header/cookie/store value into a SupportedLocale.
 * Accepts case-insensitive tags ("HI", "hi-IN") and falls back to
 * DEFAULT_LOCALE for anything unrecognized — never throws.
 */
export function toSupportedLocale(value: string | null | undefined): SupportedLocale {
  if (!value) return DEFAULT_LOCALE;
  const base = value.trim().toLowerCase().split('-')[0];
  return isSupportedLocale(base) ? base : DEFAULT_LOCALE;
}

/**
 * Resolve the active locale from (in priority order):
 *   1. an explicit cookie value (when present)
 *   2. an Accept-Language header (tags in priority order; the first
 *      SUPPORTED tag wins)
 *   3. DEFAULT_LOCALE
 */
export function resolveLocale(options: {
  cookieValue?: string | null;
  acceptLanguageHeader?: string | null;
}): SupportedLocale {
  if (options.cookieValue) {
    return toSupportedLocale(options.cookieValue);
  }
  const header = options.acceptLanguageHeader;
  if (header) {
    for (const part of header.split(',')) {
      const tag = part.split(';')[0]?.trim();
      if (tag && tag.length > 0) {
        const locale = toSupportedLocale(tag);
        // The first PARSEABLE tag decides: if it is supported we use
        // it; if it is not (e.g. "fr"), keep scanning the remaining
        // tags for a supported one.
        if (locale !== DEFAULT_LOCALE || tag.toLowerCase().startsWith('en')) {
          return locale;
        }
      }
    }
  }
  return DEFAULT_LOCALE;
}

/** Text direction for a locale ("ltr" for both agreed locales). */
export function getDirection(locale: SupportedLocale): 'ltr' | 'rtl' {
  return LOCALE_DIRECTION[locale];
}

/**
 * BCP-47 tag used for Intl formatting per locale. Both use the India
 * region for calendar/number conventions (the product's primary
 * market): en-IN gives ₹, DD/MM/YYYY; hi-IN gives Devanagari output.
 */
export const INTL_TAG: Readonly<Record<SupportedLocale, string>> = {
  en: 'en-IN',
  hi: 'hi-IN',
};
