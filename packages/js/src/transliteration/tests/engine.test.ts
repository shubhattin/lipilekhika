import { describe, expect, it } from 'vitest';
import { createTypingContext } from '../../typing';
import {
  LIST_KIND_MATRA,
  LIST_KIND_SVARA,
  getScriptData,
  typing_map_of,
  type TextMap
} from '../../utils/get_script_data';
import { SCRIPT_LIST, type script_list_type } from '../../utils/lang_list';
import { type_at_once } from '../test_commons';
import { create_ctx } from '../context';
import { is_word_cp } from '../helpers';
import { transliterate_with } from '../transliterate';
import type { CustomRulesType } from '../options';

type Options = { useNativeNumerals: boolean; includeInherentVowel: boolean };

/** A rule that never applies: with custom rules every character is read by the general step */
const NO_OP_RULES: CustomRulesType = [{ type: 'direct_replace', to_replace: [], replace_with: [] }];

/** The loop of the usual characters gives what the general step does alone */
const expect_same = (
  input: string,
  from: script_list_type,
  to: script_list_type,
  options: Options
) => {
  const [with_loop, only_steps] = [null, NO_OP_RULES].map((custom_rules) => {
    const ctx = create_ctx(getScriptData(from), getScriptData(to));
    ctx.use_native_numerals = options.useNativeNumerals;
    ctx.include_inherent_vowel = options.includeInherentVowel;
    ctx.custom_rules = custom_rules;
    return transliterate_with(ctx, input);
  });
  if (with_loop === only_steps) return;
  expect(
    with_loop,
    `mismatch ${from}->${to} ${JSON.stringify(options)} input=${JSON.stringify(input)}`
  ).toEqual(only_steps);
};

const PAIRS: readonly [script_list_type, script_list_type, readonly string[]][] = [
  [
    'Devanagari',
    'Telugu',
    ['नमस्कारः श्रीकृष्णः १२३ 0123', 'क्‍ष क‍्ष र‍्य क़ ड़ ॐ ~ !@#', 'क\u093cख\u094dग\u093e']
  ],
  ['Tamil', 'Devanagari', ['ஸாத்ம்ய கம் கௌம் ம் ம்ஹ க॒ம்', 'கொம் 123 ~']],
  ['Devanagari', 'Brahmi', ['नमस्कारः शङ्खः ०१२३']],
  ['Brahmi', 'Tamil', ['𑀰𑀗𑁆𑀔 𑀓𑀹 𑁇 𑁈']],
  [
    'Devanagari',
    'Normal',
    ['नमस्कारः क्‍ष क‍्ष र‍्य क़ ड़ 123 ~', 'क\u094d क\u093c क\u093cा क\u093c\u094d']
  ],
  ['Devanagari', 'Tamil-Extended', ['घृ॑ता भूतिः ख्या घौ॒ ध्रु ढ॒॑ छ्ल्रि ख॑ घ्', 'कॢ खॢ १२३']],
  ['Tamil', 'IAST', ['ஸாத்ம்ய கம் கௌம் ம் க॒ம் 123']],
  [
    'Normal',
    'Devanagari',
    [
      'namaskAraH kAUM k.h kqq kc k0 x #x',
      'k\u094d k\u093c ~ !@ 12345',
      'kai\u0304 kh\u0323 shhaShTha'
    ]
  ],
  ['Normal', 'Tamil-Extended', ["ghR'ta bhUtiH khyA gho_ dhru'' chhLi kh' gh_i 123 RR'"]],
  ['Normal', 'IAST', ['namaskAraH AUM logoM kRShNa shh chh aiI .L 123', 'kai\u0304 jAUM ~ !@']],
  ['Normal', 'Romanized', ['namaskAraH shh sh^ chh aiI .L 123 AUM']],
  ['IAST', 'Normal', ['saṃskṛtam Kṛṣṇa oṃ logoṃ kai\u0304 kh\u0323 123 ~']],
  ['SLP1', 'IAST', ['jAUM saMskftam OM kfzRa 123']],
  ['IAST', 'Devanagari', ['saṃskṛtam Kṛṣṇa kai\u0304 kh\u0323 oṃ 123']],
  ['Harvard-Kyoto', 'Devanagari', ['kRSNa ~a 123']],
  ['Normal', 'Brahmi', ['namaskAraH shaGkhaH k.A1 123']]
];

/** A small seeded generator (xorshift), so that a failure can be repeated */
const random = (seed: number) => (n: number) => {
  seed ^= seed << 13;
  seed ^= seed >>> 17;
  seed ^= seed << 5;
  return (seed >>> 0) % n;
};
const EXTRA = [...' \n~.-10q\u0304\u0323\u200d\u200c\u0951\u0952\u1cdaé字😀्kA²\0'];

/** The texts of a script: its characters, its map keys, and the signs which change what is around
 * them more often */
const parts_of = (script: script_list_type): string[] => {
  const data = getScriptData(script);
  const signs = data.script_type === 'brahmic' ? [data.halant, data.nuqta ?? data.halant] : [];
  return [
    ...data.map.texts,
    ...data.krama_texts,
    ...typing_map_of(data).custom_chars.map((item) => item[0]),
    ...EXTRA,
    ...Array.from({ length: 30 }, () => signs).flat()
  ];
};

describe('The fast ways give what the general step gives', () => {
  it('on texts of every kind, with every option', () => {
    for (const [from, to, inputs] of PAIRS)
      for (const input of inputs)
        for (const useNativeNumerals of [true, false])
          for (const includeInherentVowel of [false, true])
            expect_same(input, from, to, { useNativeNumerals, includeInherentVowel });
  });

  it('on random texts, for every script pair', () => {
    const next = random(0x2545f491);
    for (const from of SCRIPT_LIST) {
      const parts = parts_of(from);
      for (const to of SCRIPT_LIST) {
        if (from === to) continue;
        for (let i = 0; i < 12; i++) {
          let input = '';
          for (let n = next(12); n >= 0; n--) input += parts[next(parts.length)];
          expect_same(input, from, to, {
            useNativeNumerals: next(3) > 0,
            includeInherentVowel: next(3) === 0
          });
        }
      }
    }
  });

  it('key by key in a typing context, with the options changed inside a word', () => {
    const next = random(0x1b873593);
    for (const to of SCRIPT_LIST) {
      const parts = [...typing_map_of(getScriptData(to)).texts, ...'aiuAIURkgtdnmyrlvsh', ...EXTRA];
      for (let i = 0; i < 40; i++) {
        const options = { useNativeNumerals: next(3) > 0, includeInherentVowel: next(3) === 0 };
        const ctx = createTypingContext(to, { ...options, autoContextClearTimeMs: Infinity });
        let input = '';
        let output = '';
        let starts_in_word = false;
        for (let n = 1 + next(8); n > 0; n--) {
          for (const key of parts[next(parts.length)]) {
            if (next(12) === 0) {
              options.includeInherentVowel = !options.includeInherentVowel;
              ctx.updateIncludeInherentVowel(options.includeInherentVowel);
            }
            if (next(20) === 0) {
              options.useNativeNumerals = !options.useNativeNumerals;
              ctx.updateUseNativeNumerals(options.useNativeNumerals);
            }
            input += key;
            const diff = ctx.takeKeyInput(key);
            output =
              output.slice(0, output.length - diff.to_delete_chars_count) + diff.diff_add_text;
            const expected = type_at_once(input, to, options, starts_in_word);
            expect(
              { output, context_length: diff.context_length },
              `mismatch typing ${to} ${JSON.stringify(options)} input=${JSON.stringify(input)}`
            ).toEqual(expected);
            if (diff.context_length === 0) {
              input = output = '';
              starts_in_word = is_word_cp(key.codePointAt(0)!);
            }
          }
        }
      }
    }
  });
});

describe('What the engine takes from the script data', () => {
  it('a krama text has at most 8 UTF-16 units', () => {
    for (const script of SCRIPT_LIST)
      expect(Math.max(...getScriptData(script).krama_lengths), script).toBeLessThanOrEqual(8);
  });

  it('only a match without a single krama, or ॐ, is past a vowel and something else', () => {
    const { krama_kinds } = getScriptData('Devanagari');
    const is_vowel = (k: number) =>
      krama_kinds[k] === LIST_KIND_SVARA || krama_kinds[k] === LIST_KIND_MATRA;
    for (const script of SCRIPT_LIST) {
      const data = getScriptData(script);
      const maps: TextMap[] = [typing_map_of(data)];
      if (data.script_type === 'other') maps.push(data.map);
      for (const { texts, kramas, has_krama } of maps) {
        texts.forEach((text, i) => {
          let vowel = false;
          let part = '';
          for (const char of text) {
            part += char;
            const part_index = texts.indexOf(part);
            if (!has_krama[part_index]) continue;
            const krama = kramas[part_index];
            if (krama.length === 1 && is_vowel(krama[0])) vowel = true;
            else if (vowel) {
              const is_single = has_krama[i] && kramas[i].length === 1;
              if (is_single) expect(kramas[i][0], `${script} ${text}`).toBeLessThanOrEqual(0);
            }
          }
        });
      }
    }
  });
});
