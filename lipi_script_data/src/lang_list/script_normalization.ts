import {
  type script_and_lang_list_type,
  type script_list_type,
  LANG_LIST,
  LANG_SCRIPT_MAP,
  SCRIPT_LIST
} from '.';

/** Script and language short codes used to derive {@link alternate_script_type}. */
export const ALTERNATES = [
  /* Script Alternates */
  'de', // Devanagari
  'dev', // Devanagari
  'te', // Telugu
  'tel', // Telugu
  'tam', // Tamil
  'tam-ext', // Tamil-Extended
  'ta-ext', // Tamil-Extended
  'ben', // Bengali
  'be', // Bengali
  'ka', // Kannada
  'kan', // Kannada
  'gu', // Gujarati
  'guj', // Gujarati
  'mal', // Malayalam
  'or', // Odia
  'od', // Odia
  'oriya', // Odia
  'si', // Sinhala
  'sinh', // Sinhala
  'sin', // Sinhala
  'en', // Normal
  'eng', // Normal
  'la', // Normal
  'lat', // Normal
  'nor', // Normal
  'norm', // Normal
  'rom', // romanized
  'gur', // Gurumukhi
  'as', // Assamese
  'slp1', // SLP1
  'slp', // SLP1
  'hk', // Harvard-Kyoto
  'itrans', // ITRANS
  'iast', // IAST

  /* Language Alternates (Do not repeat) */
  'sa', // Devanagari (Sanskrit)
  'san', // Devanagari (Sanskrit)
  'hin', // Devanagari (Hindi)
  'hi', // Devanagari (Hindi)
  'mar', // Devanagari (Marathi)
  'ne', // Devanagari (Nepali)
  'nep', // Devanagari (Nepali)
  'pun' // Gurumukhi (Punjabi)
] as const;

export type alternate_script_type = (typeof ALTERNATES)[number];

export const ALTERNATE_TO_SCRIPT_MAP: Record<alternate_script_type, script_list_type> = {
  de: 'Devanagari',
  dev: 'Devanagari',
  te: 'Telugu',
  tel: 'Telugu',
  tam: 'Tamil',
  'tam-ext': 'Tamil-Extended',
  'ta-ext': 'Tamil-Extended',
  ben: 'Bengali',
  be: 'Bengali',
  ka: 'Kannada',
  kan: 'Kannada',
  gu: 'Gujarati',
  guj: 'Gujarati',
  mal: 'Malayalam',
  or: 'Odia',
  od: 'Odia',
  oriya: 'Odia',
  si: 'Sinhala',
  sinh: 'Sinhala',
  sin: 'Sinhala',
  en: 'Normal',
  eng: 'Normal',
  la: 'Normal',
  lat: 'Normal',
  nor: 'Normal',
  norm: 'Normal',
  rom: 'Romanized',
  gur: 'Gurumukhi',
  as: 'Assamese',
  slp1: 'SLP1',
  slp: 'SLP1',
  hk: 'Harvard-Kyoto',
  itrans: 'ITRANS',
  iast: 'IAST',
  sa: 'Devanagari',
  san: 'Devanagari',
  hin: 'Devanagari',
  hi: 'Devanagari',
  mar: 'Devanagari',
  ne: 'Devanagari',
  nep: 'Devanagari',
  pun: 'Gurumukhi'
} as const;

const NORMALIZED_SCRIPT_MAP = new Map<string, script_list_type>();
for (const script of SCRIPT_LIST) {
  NORMALIZED_SCRIPT_MAP.set(script, script);
  NORMALIZED_SCRIPT_MAP.set(script.toLowerCase(), script);
}
for (const lang of LANG_LIST) {
  const script = LANG_SCRIPT_MAP[lang];
  if (!NORMALIZED_SCRIPT_MAP.has(lang)) NORMALIZED_SCRIPT_MAP.set(lang, script);
  const lower = lang.toLowerCase();
  if (!NORMALIZED_SCRIPT_MAP.has(lower)) NORMALIZED_SCRIPT_MAP.set(lower, script);
}
for (const [alt, script] of Object.entries(ALTERNATE_TO_SCRIPT_MAP)) {
  if (!NORMALIZED_SCRIPT_MAP.has(alt)) NORMALIZED_SCRIPT_MAP.set(alt, script);
}

export type script_input_name_type = alternate_script_type | script_and_lang_list_type;

export const getNormalizedScriptName = (name: script_input_name_type): script_list_type | null => {
  if (typeof name !== 'string') return null;
  const direct = NORMALIZED_SCRIPT_MAP.get(name);
  if (direct !== undefined) return direct;
  return NORMALIZED_SCRIPT_MAP.get(name.toLowerCase()) ?? null;
};
