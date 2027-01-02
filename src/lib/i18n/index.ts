// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — i18n core (mandate §19)
//
// t(): message lookup with {placeholder} interpolation and an explicit
// fallback to the DEFAULT_LOCALE for a missing translation. Combined
// with the catalog parity guarantee (same key set in every locale,
// enforced by tests), t() can never render a mixed-language string: a
// key either exists translated in the active locale or falls back to
// complete English — never a raw key, never a half-translated UI.
//
// INTEGRATION STATUS: foundation only. Wiring this into components
// (which surfaces ship Hindi) is a pending product-owner decision per
// MASTER-REQUIREMENTS §4.25 — nothing in the UI consumes it yet, so
// today's interface stays 100% English by construction.
// ═══════════════════════════════════════════════════════════════════

import { DEFAULT_LOCALE, type SupportedLocale } from './config';
import { en, type MessageCatalog, type MessageKey } from './messages/en';
import { hi } from './messages/hi';

/** All catalogs, keyed by locale. Register future locales here. */
export const CATALOGS: Readonly<Record<SupportedLocale, MessageCatalog>> = {
  en,
  hi,
};

/** Interpolate {placeholders} in a message string. */
export function interpolate(template: string, params?: Record<string, string | number>): string {
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (match, key: string) =>
    Object.prototype.hasOwnProperty.call(params, key) ? String(params[key]) : match,
  );
}

/**
 * Translate a key in the active locale. Falls back to DEFAULT_LOCALE
 * when the key is missing from the active catalog (parity tests make
 * this unreachable for committed catalogs — the fallback is a safety
 * net for in-flight development).
 */
export function t(
  key: MessageKey,
  locale: SupportedLocale = DEFAULT_LOCALE,
  params?: Record<string, string | number>,
): string {
  const catalog = CATALOGS[locale] ?? CATALOGS[DEFAULT_LOCALE];
  const template = catalog[key] ?? CATALOGS[DEFAULT_LOCALE][key];
  return interpolate(template, params);
}

/** The full message catalog for a locale (for hydration / next-intl handoff). */
export function getMessages(locale: SupportedLocale): MessageCatalog {
  return CATALOGS[locale] ?? CATALOGS[DEFAULT_LOCALE];
}

/** All keys across all locales MUST be identical — this is the parity check. */
export function catalogParityIssues(): Array<{ locale: SupportedLocale; missing: MessageKey[]; extra: string[] }> {
  const referenceKeys = new Set(Object.keys(CATALOGS[DEFAULT_LOCALE]));
  const issues: Array<{ locale: SupportedLocale; missing: MessageKey[]; extra: string[] }> = [];
  for (const [locale, catalog] of Object.entries(CATALOGS) as Array<[SupportedLocale, MessageCatalog]>) {
    const keys = new Set(Object.keys(catalog));
    const missing = [...referenceKeys].filter((k) => !keys.has(k));
    const extra = [...keys].filter((k) => !referenceKeys.has(k));
    if (missing.length > 0 || extra.length > 0) {
      issues.push({ locale, missing: missing as MessageKey[], extra });
    }
  }
  return issues;
}

/** True when a catalog entry is missing, empty or whitespace-only. */
export function hasBlankTranslations(locale: SupportedLocale): MessageKey[] {
  const catalog = CATALOGS[locale] ?? CATALOGS[DEFAULT_LOCALE];
  return (Object.keys(catalog) as MessageKey[]).filter((key) => {
    const value = catalog[key];
    return typeof value !== 'string' || value.trim().length === 0;
  });
}

// Re-export the configuration helpers for a single import surface.
export * from './config';
export * from './format';
