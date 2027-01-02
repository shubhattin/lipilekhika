import type { ScriptListType } from 'lipilekhika';
import { createTypingContext } from 'lipilekhika/typing';

export type TypingOptionExamples = {
  /** what typing `k` gives without / with the inherent vowel */
  vowel: { off: string; on: string } | null;
  /** what typing `1` gives without / with native numerals */
  numerals: { off: string; on: string } | null;
};

const typeKeys = (
  script: ScriptListType,
  keys: string,
  options: { includeInherentVowel?: boolean; useNativeNumerals?: boolean }
) => {
  const ctx = createTypingContext(script, options);
  let out = '';
  for (const key of keys) {
    const diff = ctx.takeKeyInput(key);
    out = out.slice(0, out.length - diff.to_delete_chars_count) + diff.diff_add_text;
  }
  return out;
};

const cache = new Map<ScriptListType, TypingOptionExamples>();

/**
 * Real examples of the two typing options in a script, made by typing with each setting.
 * An option that makes no difference in the script (as in the Latin ones) is `null`.
 */
export const getTypingOptionExamples = (script: ScriptListType): TypingOptionExamples => {
  let examples = cache.get(script);
  if (!examples) {
    const vowelOff = typeKeys(script, 'k', { includeInherentVowel: false });
    const vowelOn = typeKeys(script, 'k', { includeInherentVowel: true });
    const numOff = typeKeys(script, '1', { useNativeNumerals: false });
    const numOn = typeKeys(script, '1', { useNativeNumerals: true });
    examples = {
      vowel: vowelOff !== vowelOn ? { off: vowelOff, on: vowelOn } : null,
      numerals: numOff !== numOn ? { off: numOff, on: numOn } : null
    };
    cache.set(script, examples);
  }
  return examples;
};
