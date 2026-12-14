import { describe, expect, it } from 'vitest';
import { ensureTypingMapLoaded, getScriptData } from '../../utils/get_script_data';
import type { script_list_type } from '../../utils/lang_list';
import { transliterate_text_core, transliterate_text_core_generic } from '../transliterate';
import { applyTypingInputAliases } from '../helpers';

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
  ['IAST', 'Devanagari', ['saṃskṛtam Kṛṣṇa kai\u0304 kh\u0323 oṃ 123']],
  ['Harvard-Kyoto', 'Devanagari', ['kRSNa ~a 123']],
  ['Normal', 'Brahmi', ['namaskAraH shaGkhaH k.A1 123']]
];

describe('Streaming fast paths match generic path', () => {
  it('produces identical output and context_length across modes and options', async () => {
    for (const [from, to, inputs] of PAIRS) {
      const [fromData, toData] = await Promise.all([getScriptData(from), getScriptData(to)]);
      if (from === 'Normal') await ensureTypingMapLoaded(toData);
      const typingModes = from === 'Normal' ? [false, true] : [false];
      for (const input of inputs) {
        for (const useNativeNumerals of [true, false]) {
          for (const includeInherentVowel of [false, true]) {
            for (const typing_mode of typingModes) {
              const fast = transliterate_text_core(input, from, to, fromData, toData, {}, [], {
                typing_mode,
                useNativeNumerals,
                includeInherentVowel
              });
              const prepared =
                typing_mode && from === 'Normal' ? applyTypingInputAliases(input, to) : input;
              const generic = transliterate_text_core_generic(
                prepared,
                from,
                to,
                fromData,
                toData,
                {},
                [],
                typing_mode,
                useNativeNumerals,
                includeInherentVowel
              );
              expect(
                fast,
                `mismatch ${from}->${to} typing=${typing_mode} native=${useNativeNumerals} inherent=${includeInherentVowel} input=${JSON.stringify(input)}`
              ).toEqual(generic);
            }
          }
        }
      }
    }
  });
});
