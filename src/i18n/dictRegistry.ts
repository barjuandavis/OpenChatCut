// The locale dictionaries are ~560 kB+ of source. Importing them statically
// put all of them in the entry chunk, so every user downloaded and parsed
// languages they cannot read before the first frame. Each locale is fetched on
// demand instead.
//
// t()/tData() stay SYNCHRONOUS: they read whatever is loaded and fall back to
// the key itself — the English source string — so nothing ever renders blank.
// main.tsx awaits the active locale's dictionary before the first render, so no
// rendered frame sees the fallback.
import { chineseUi, keyAliases } from './aliases';
import type { Locale } from './locale';

export interface LocaleDicts {
  /** UI copy for the active locale, keyed by the English source string. */
  readonly ui: Record<string, string>;
  /** Legacy Chinese original → English key, for labels not flipped to English yet. */
  readonly aliases: Record<string, string>;
  /** Display names for **data** (template/sound/music names). */
  readonly data: Record<string, string>;
  /** Data names consulted when `data` has no entry. */
  readonly dataFallback: Record<string, string>;
}

const EMPTY: Record<string, string> = Object.freeze({});

/** Nothing loaded: every lookup falls through to the key itself. */
const NONE: LocaleDicts = Object.freeze({
  ui: EMPTY, aliases: EMPTY, data: EMPTY, dataFallback: EMPTY,
});

// Replaced, never mutated, so a lookup mid-load sees one consistent snapshot.
let loaded: Readonly<Partial<Record<Locale, LocaleDicts>>> = {};
const inFlight = new Map<Locale, Promise<void>>();

async function fetchDicts(locale: Locale): Promise<LocaleDicts> {
  // dict/en is the Chinese → English table: English needs no UI dictionary (the
  // key is the text), every locale needs the aliases, and Chinese is its inverse.
  const [en, enData] = await Promise.all([
    import('./dict/en'), import('./dict/en/templates-data'),
  ]);
  const aliases = keyAliases(en.EN);
  if (locale === 'zh') {
    const { ZH_DATA } = await import('./dict/zh');
    return { ui: chineseUi(aliases), aliases, data: ZH_DATA, dataFallback: EMPTY };
  }
  if (locale === 'en') {
    return { ui: EMPTY, aliases, data: enData.default, dataFallback: EMPTY };
  }
  if (locale === 'ru') {
    // Russian has no data-name table of its own; it shows the English names.
    const ru = await import('./dict/ru');
    return { ui: ru.RU, aliases, data: enData.default, dataFallback: EMPTY };
  }
  if (locale === 'ko') {
    const [ko, koData] = await Promise.all([import('./dict/ko'), import('./dict/ko/templates-data')]);
    return { ui: ko.KO, aliases, data: koData.default, dataFallback: enData.default };
  }
  if (locale === 'th') {
    const [th, thData] = await Promise.all([import('./dict/th'), import('./dict/th/templates-data')]);
    return { ui: th.TH, aliases, data: thData.default, dataFallback: enData.default };
  }
  const [it, itData] = await Promise.all([import('./dict/it'), import('./dict/it/templates-data')]);
  return { ui: it.IT, aliases, data: itData.default, dataFallback: enData.default };
}

/** The dictionaries currently in memory for `locale` (empty until loaded). */
export function localeDicts(locale: Locale): LocaleDicts {
  return loaded[locale] ?? NONE;
}

/** True once `locale`'s dictionaries are in memory and lookups are complete. */
export function localeDictReady(locale: Locale): boolean {
  return loaded[locale] !== undefined;
}

/** Load `locale`'s dictionaries once; concurrent callers share the same fetch. */
export function ensureLocaleDict(locale: Locale): Promise<void> {
  const pending = inFlight.get(locale);
  if (pending) return pending;
  const task = fetchDicts(locale)
    .then((dicts) => { loaded = { ...loaded, [locale]: dicts }; })
    .catch(() => {
      // A failed chunk fetch (offline, stale deploy) must not blank the UI —
      // t() keeps returning the English key. Drop the memo so switching
      // back to this locale retries instead of being stuck on the failure.
      inFlight.delete(locale);
    });
  inFlight.set(locale, task);
  return task;
}
