// Locale dictionaries are fetched lazily per locale, and keyed by the English
// source text. This pins the lookup rules, per language:
//   t:     en → the key itself · zh/it/ru/ko/th → own dictionary, then the English key
//   tData: zh → ZH_DATA · en → EN_DATA · it → IT_DATA then EN_DATA · ru → EN_DATA · ko → KO_DATA then EN_DATA · th → TH_DATA then EN_DATA
// plus the legacy alias table (a Chinese original resolves like its English key)
// and the "never go blank" contract while a dictionary is still in flight.
// npx tsx src/i18n/dictRegistry.verify.ts
import assert from 'node:assert/strict';

Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: { getItem: () => 'zh', setItem: () => undefined },
});
Object.defineProperty(globalThis, 'document', {
  configurable: true,
  value: { documentElement: { lang: 'zh-CN' } },
});

const { ensureLocaleDict, setLocale, t, tData } = await import('./locale.ts');
const { localeDicts } = await import('./dictRegistry.ts');
const { KEY_CONTEXT, keyAliases, keyText } = await import('./aliases.ts');
const { EN } = await import('./dict/en');
const { IT } = await import('./dict/it');
const { RU } = await import('./dict/ru');
const { KO } = await import('./dict/ko');
const { TH } = await import('./dict/th');
const { ZH_DATA } = await import('./dict/zh');
const EN_DATA = (await import('./dict/en/templates-data')).default;
const IT_DATA = (await import('./dict/it/templates-data')).default;
const KO_DATA = (await import('./dict/ko/templates-data')).default;
const TH_DATA = (await import('./dict/th/templates-data')).default;

const ALIASES = keyAliases(EN);
const KEYS = Object.keys(EN).map((zh) => ALIASES[zh] ?? zh);
const CJK = /[㐀-鿿]/;

// ── every Chinese original owns exactly one key ──────────────────────────────
{
  const owners = new Map<string, string[]>();
  for (const zh of Object.keys(EN)) {
    const key = ALIASES[zh] ?? zh;
    owners.set(key, [...(owners.get(key) ?? []), zh]);
  }
  const shared = [...owners].filter(([, originals]) => originals.length > 1)
    .map(([key, originals]) => `${key} ← ${originals.join(' | ')}`);
  assert.deepEqual(shared, [],
    'two Chinese originals share one English text: give the later one a suffix in KEY_CONTEXT (aliases.ts)');
  const stale = Object.keys(KEY_CONTEXT).filter((zh) => !(zh in EN));
  assert.deepEqual(stale, [], 'KEY_CONTEXT names Chinese originals that dict/en no longer has');
  const shadowed = Object.keys(ALIASES).filter((zh) => owners.has(zh));
  assert.deepEqual(shadowed, [], 'a legacy alias must not also be an English key');
}

// ── the translated dictionaries are keyed by English, not by Chinese ─────────
for (const [name, dict] of Object.entries({ IT, RU, KO, TH })) {
  const legacy = Object.keys(dict).filter((key) => key in ALIASES);
  assert.deepEqual(legacy, [], `${name} still has Chinese keys: run npx tsx scripts/i18n-flip.mts`);
}

// ── in flight: the key stands in, never an empty string ──────────────────────
{
  setLocale('en');
  assert.equal(t('Export'), 'Export', 'before the dictionary lands, t() returns the English key');
  assert.equal(t('导出'), '导出', 'a legacy Chinese key passes through until the aliases land');
  assert.equal(tData('Bar Chart - Annual Sales'), 'Bar Chart - Annual Sales',
    'tData() likewise passes the original through');
}

// ── en: the key is the text ─────────────────────────────────────────────────
{
  await ensureLocaleDict('en');
  for (const zh of Object.keys(EN)) {
    assert.equal(t(zh), EN[zh], `en resolves the legacy Chinese key ${zh}`);
    assert.equal(t(ALIASES[zh] ?? zh), EN[zh], `en shows the key text for ${zh}`);
  }
  assert.equal(t('Speed@@retime'), 'Speed', 'the context suffix never reaches the screen');
  assert.equal(t('No dictionary has this key'), 'No dictionary has this key', 'an unknown key shows itself');
  const dataKey = Object.keys(EN_DATA)[0]!;
  assert.equal(tData(dataKey), EN_DATA[dataKey], 'en data names read EN_DATA');
}

// ── zh: the inverse of the alias table ──────────────────────────────────────
{
  setLocale('zh');
  await ensureLocaleDict('zh');
  for (const zh of Object.keys(EN)) {
    assert.equal(t(ALIASES[zh] ?? zh), zh, `zh shows the Chinese original for ${ALIASES[zh] ?? zh}`);
    assert.equal(t(zh), zh, `zh keeps the legacy Chinese key ${zh}`);
  }
  assert.equal(t('No dictionary has this key'), 'No dictionary has this key',
    'copy with no Chinese entry yet shows English');
  const dataKey = Object.keys(ZH_DATA)[0]!;
  assert.equal(tData(dataKey), ZH_DATA[dataKey], 'zh data names read ZH_DATA');
}

// ── it / ru / ko / th: own dictionary first, English for anything missing ────
const translated = { it: IT, ru: RU, ko: KO, th: TH } as const;
for (const locale of ['it', 'ru', 'ko', 'th'] as const) {
  const dict: Record<string, string> = translated[locale];
  setLocale(locale);
  await ensureLocaleDict(locale);
  for (const [zh, key] of Object.entries(ALIASES)) {
    const want = dict[key] ?? keyText(key);
    assert.equal(t(key), want, `${locale} reads its dictionary, then the English key, for ${key}`);
    assert.equal(t(zh), want, `${locale} resolves the legacy Chinese key ${zh}`);
    assert.ok(!CJK.test(want) || CJK.test(keyText(key)) || dict[key] !== undefined,
      `${locale} must never fall back to Chinese for ${key}`);
  }
}
assert.ok(KEYS.some((key) => !(key in RU)), 'the fixture needs a key Russian has not translated');

// ── data names ──────────────────────────────────────────────────────────────
{
  setLocale('it');
  const italianData = Object.keys(IT_DATA)[0]!;
  assert.equal(tData(italianData), IT_DATA[italianData], 'it prefers IT_DATA');
  assert.equal(localeDicts('it').dataFallback, EN_DATA, 'it falls back to EN_DATA for data names');
  setLocale('th');
  const thaiData = Object.keys(TH_DATA)[0]!;
  assert.equal(tData(thaiData), TH_DATA[thaiData], 'th prefers TH_DATA');
  assert.equal(localeDicts('th').dataFallback, EN_DATA, 'th falls back to EN_DATA for data names');
  setLocale('ru');
  const dataKey = Object.keys(EN_DATA)[0]!;
  assert.equal(tData(dataKey), EN_DATA[dataKey], 'ru data names read EN_DATA');
  setLocale('ko');
  const builtIn = Object.keys(ZH_DATA)[0]!;
  assert.equal(tData(builtIn), KO_DATA[builtIn], 'ko translates English-key data names');
  const selfMade = Object.keys(EN_DATA)[0]!;
  assert.equal(tData(selfMade), KO_DATA[selfMade], 'ko translates Chinese-key data names');
  assert.equal(localeDicts('ko').dataFallback, EN_DATA, 'ko falls back to EN_DATA for data names');
}

// ── placeholders survive the table swap ─────────────────────────────────────
{
  setLocale('zh');
  assert.equal(t('已选 {n} 项', { n: 3 }), '已选 3 项', 'placeholders are still substituted');
  assert.equal(t('Missing {missing}', {}), 'Missing {missing}', 'an absent param leaves the placeholder');
}

console.log(`dictRegistry.verify: ${KEYS.length} English-first keys resolve in every locale`);
