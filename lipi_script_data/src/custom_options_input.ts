import type { script_list_type } from './lang_list';
import type { KramaKeysExtendedType } from './krama_array_keys';

const VARGAS = {
  ka: ['k', 'kz', 'kh', 'khz', 'g', 'gz', 'g1', 'gh'],
  cha: ['C', 'Ch', 'j', 'jz', 'j1', 'jh'],
  Ta: ['T', 'Th', 'D', 'Dz', 'D1', 'Dh', 'Dhz'],
  ta: ['t', 'th', 'd', 'dh'],
  pa: ['p', 'ph', 'b', 'b1', 'bh']
} satisfies Record<string, KramaKeysExtendedType[]>;

// Input types
type ReplacePrevKramaKeysRule = {
  /** Checked in the input: whether the `prev` krama keys come before any one of the `following` ones */
  type: 'replace_prev_krama_keys';
  prev: KramaKeysExtendedType[];
  following: KramaKeysExtendedType[];
  /** will be combined to a single string.
   * Replaces the previous
   */
  replace_with: KramaKeysExtendedType[];
};
type DirectReplaceRule = {
  /** Checked in the output, after every krama that is written */
  type: 'direct_replace';
  /** the krama keys to replace */
  to_replace: KramaKeysExtendedType[];
  replace_with: (KramaKeysExtendedType | null)[];
  /** If this is present it will take precedence over the replace_with array.
   * Text here will be directly without any krama mappings
   */
  replace_text?: string;
};
type CustomOptionsRecordType = {
  from_script_name?: script_list_type[];
  from_script_type?: 'brahmic' | 'other' | 'all';
  to_script_name?: script_list_type[];
  to_script_type?: 'brahmic' | 'other' | 'all';
  rules: (ReplacePrevKramaKeysRule | DirectReplaceRule)[];
};
type InputCustomOptionsType = Record<`${string}:${string}`, CustomOptionsRecordType>;

// Output types
type out_ReplacePrevKramaKeysRule = Pick<ReplacePrevKramaKeysRule, 'type'> & {
  prev: number[];
  following: number[];
  replace_with: number[];
};
type out_DirectReplaceRule = Pick<DirectReplaceRule, 'type'> & {
  to_replace: number[];
  replace_with: number[];
  replace_text?: string;
};
// Using the krama key index instead of the krama key directly to have support for multiple scripts at a time
// As same corresponding key values will have identical indexes across scripts
/** This is final type that will be actually used by the transliterator */
export type TransOptionsType = Record<
  `${string}:${string}`,
  Omit<CustomOptionsRecordType, 'rules'> & {
    rules: (out_ReplacePrevKramaKeysRule | out_DirectReplaceRule)[];
  }
>;

const custom_options_input = {
  /**
   * Replace G and J with n
   * Its more natural to read
   *
   * Example: raJjitiam -> ranjitam, raGgam -> rangam
   */
  'all_to_normal:replace_pancham_varga_varna_with_n': {
    from_script_type: 'all',
    to_script_name: ['Normal'],
    rules: [
      // ka varga
      // {
      //   type: 'replace_prev_krama_keys',
      //   prev: ['G'],
      //   following: VARGAS.ka,
      //   replace_with: ['n']
      // },
      // // cha varga
      // {
      //   type: 'replace_prev_krama_keys',
      //   prev: ['J'],
      //   following: VARGAS.cha,
      //   replace_with: ['n']
      // },

      // We can also directly replace G and J with n
      // Also accommodates for ज्ञ (jJ -> jn)
      {
        type: 'direct_replace',
        to_replace: ['G', 'J'],
        replace_with: ['n']
      }
    ]
  },
  /**
   * Replace the varga's(ka, cha, Ta, ta, pa) pancham varna preceded by other varga vyanjanas with anuvsvAra
   *
   * Example: kAGkShate(Devanagari) -> kAMkShate(Telugu)
   */
  'brahmic_to_brahmic:replace_pancham_varga_varna_with_anusvAra': {
    from_script_type: 'brahmic',
    to_script_type: 'brahmic',
    rules: [
      // ka varga
      {
        type: 'replace_prev_krama_keys',
        prev: ['G', 'halant'],
        following: VARGAS.ka,
        replace_with: ['anusvAra']
      },
      // cha varga
      {
        type: 'replace_prev_krama_keys',
        prev: ['J', 'halant'],
        following: VARGAS.cha,
        replace_with: ['anusvAra']
      },
      // Ta varga
      {
        type: 'replace_prev_krama_keys',
        prev: ['N', 'halant'],
        following: VARGAS.Ta,
        replace_with: ['anusvAra']
      },
      // ta varga
      {
        type: 'replace_prev_krama_keys',
        prev: ['n', 'halant'],
        following: VARGAS.ta,
        replace_with: ['anusvAra']
      },
      // pa varga
      {
        type: 'replace_prev_krama_keys',
        prev: ['m', 'halant'],
        following: VARGAS.pa,
        replace_with: ['anusvAra']
      }
    ]
  },
  /** Use conjunct(saMyuktAkShara) enabling halant (halant + \u200d) */
  'all_to_sinhala:use_conjunct_enabling_halant': {
    from_script_type: 'all',
    to_script_name: ['Sinhala'],
    rules: [
      {
        type: 'direct_replace',
        to_replace: ['halant'],
        replace_with: [],
        replace_text: '්' + '\u200d'
      }
    ]
  },
  /** Remove virAma (.) and pUrNa virAma (..) from the text */
  'all_to_normal:remove_virAma_and_double_virAma': {
    from_script_type: 'all',
    to_script_name: ['Normal', 'Romanized'],
    rules: [
      {
        type: 'direct_replace',
        to_replace: ['double_virama', 'virama'],
        replace_with: [null]
      }
    ]
  },
  /** Replace avagraha('') with a */
  'all_to_normal:replace_avagraha_with_a': {
    from_script_type: 'all',
    to_script_name: ['Normal', 'Romanized'],
    rules: [
      {
        type: 'direct_replace',
        to_replace: ['avagraha'],
        replace_with: ['a-svara']
      }
    ]
  },

  // Typing Options

  /** This option will be enabled in typing mode.
   * Can also be provided as a custom transliteration option.
   *
   * This mode uses duplicate alternatives for typing + typing script specific characters
   */
  'normal_to_all:use_typing_chars': {
    from_script_name: ['Normal'],
    to_script_type: 'all',
    // ^ 'all` is the typing script target
    rules: []
  },
  /**
   * Duplicate alternatives will be mapped to their base forms and
   * script specific charcaters will use the custom normal key
   */
  'all_to_normal:preserve_specific_chars': {
    from_script_type: 'all',
    to_script_name: ['Normal'],
    rules: []
  },
  /**
   * Keep the inherent vowel (schwa) of a consonant not followed by a vowel, instead of adding a
   * halant. Same as `includeInherentVowel` in typing.
   *
   * Example: kamal -> कमल (default कमल्), a consonant before another one still takes a halant: namste -> नम्स्ते
   */
  'normal_to_brahmic:include_inherent_vowel': {
    from_script_type: 'other',
    to_script_type: 'brahmic',
    rules: []
  },
  /**
   * Keep ASCII digits (0-9) as they are, instead of writing them as the native numerals of the
   * script. Same as `useNativeNumerals: false` in typing.
   *
   * Example: 2025 -> 2025 (default २०२५)
   */
  'normal_to_brahmic:keep_ascii_numerals': {
    from_script_type: 'other',
    to_script_type: 'brahmic',
    rules: []
  }
} satisfies InputCustomOptionsType;

/** The keys of the custom options (transliteration options) */
export type CustomOptionKey = keyof typeof custom_options_input;

export const CustomOptionsInput: InputCustomOptionsType = custom_options_input;
