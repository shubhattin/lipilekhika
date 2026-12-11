import {
  COMPACT_FLAG_HAS_NEXT,
  COMPACT_FLAG_HAS_TRANS,
  COMPACT_NO_OVERFLOW,
  KRAMA_FLAG_HALANT,
  KRAMA_FLAG_NUQTA,
  KRAMA_KIND_HAS_OUTPUT,
  KRAMA_KIND_PREFIX_ONLY,
  LIST_KIND_ANYA,
  LIST_KIND_MATRA,
  LIST_KIND_NONE,
  LIST_KIND_SVARA,
  LIST_KIND_VYANJANA,
  ensureTypingLookups,
  type CompactTrie,
  type ScriptData
} from '../utils/get_script_data';
import { DIRECT_KRAMA_FLAG, SKIP_CHAR_TAG } from '../utils/get_script_data/char_table';
import {
  isLatinCombiningMark,
  isVedicSvaraTailCp,
  is_fully_read_krama,
  kramaIndexOfChar,
  textToKramaMapIndex,
  ZWJ,
  ZWNJ
} from './helpers';

const PREV_KIND_MASK = 0x0f;
const PREV_NUQTA_BIT = 0x10;
const PREV_VYANJANA_NUQTA_MASK = (PREV_KIND_MASK << 8) | PREV_NUQTA_BIT;
const PREV_VYANJANA_NUQTA_VAL = (LIST_KIND_VYANJANA << 8) | PREV_NUQTA_BIT;
const PREV_VYANJANA_MATRA_MASK = (PREV_KIND_MASK << 8) | PREV_KIND_MASK;
const PREV_VYANJANA_MATRA_VAL = (LIST_KIND_VYANJANA << 8) | LIST_KIND_MATRA;
const PREV_VYANJANA_NUQTA_MATRA_MASK =
  (PREV_KIND_MASK << 16) | (PREV_NUQTA_BIT << 8) | PREV_KIND_MASK;
const PREV_VYANJANA_NUQTA_MATRA_VAL =
  (LIST_KIND_VYANJANA << 16) | (PREV_NUQTA_BIT << 8) | LIST_KIND_MATRA;

const ASCII_DIGIT_STRS = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'];

const prevCharIdx = (text: string, idx: number): number => {
  if (idx <= 1) return idx - 1;
  const low = text.charCodeAt(idx - 1);
  const high = text.charCodeAt(idx - 2);
  return low >= 0xdc00 && low <= 0xdfff && high >= 0xd800 && high <= 0xdbff ? idx - 2 : idx - 1;
};

function trieNextTarget(trie: CompactTrie, match_index: number, next_cp: number): number {
  if (trie.t0_cp[match_index] === next_cp) return trie.t0_target[match_index];
  if (trie.t1_cp[match_index] === next_cp) return trie.t1_target[match_index];
  const ov_idx = trie.overflow_idx[match_index];
  if (ov_idx !== COMPACT_NO_OVERFLOW) {
    const ov = trie.overflow[ov_idx];
    if (ov.table !== null) return ov.table.get(next_cp);
    const cps = ov.cps!;
    for (let i = 0; i < cps.length; i++) {
      if (cps[i] === next_cp) return ov.targets![i];
    }
  }
  return -1;
}

function signHasBaseStr(script_data: ScriptData, text: string, pos: number): boolean {
  let end = pos;
  let prev = prevCharIdx(text, end);
  while (prev >= 0 && isVedicSvaraTailCp(text.codePointAt(prev)!)) {
    end = prev;
    prev = prevCharIdx(text, end);
  }
  if (prev < 0) return false;
  let krama_index = kramaIndexOfChar(script_data, text.codePointAt(prev)!);
  if (krama_index === -1 && prev > 0) {
    const map_index = textToKramaMapIndex(
      script_data,
      text.substring(prevCharIdx(text, prev), end)
    );
    if (map_index !== -1) {
      const krama = script_data.compact_map.kramas[map_index];
      if (krama !== null && krama.length > 0) {
        krama_index = krama[krama.length - 1];
      }
    }
  }
  if (krama_index < 0 || krama_index >= script_data.krama_kinds.length) return false;
  const kind = script_data.krama_kinds[krama_index];
  return kind === LIST_KIND_VYANJANA || kind === LIST_KIND_SVARA || kind === LIST_KIND_MATRA;
}

function nfdSplitBeforeMarkedLetterStr(
  lookup_data: ScriptData,
  use_typing_map: boolean,
  match_index: number,
  text: string,
  start_pos: number,
  end_pos: number,
  mark_cp: number
): number {
  const next_cps = use_typing_map
    ? lookup_data.next_cps_typing_text_to_krama_map[match_index]
    : lookup_data.next_cps_text_to_krama_map[match_index];
  if (!isLatinCombiningMark(mark_cp) || (next_cps !== null && next_cps.includes(mark_cp))) {
    return -1;
  }
  const last_index = prevCharIdx(text, end_pos);
  const head_index = textToKramaMapIndex(
    lookup_data,
    text.substring(start_pos, last_index),
    use_typing_map
  );
  if (head_index === -1) return -1;
  const trie = use_typing_map ? lookup_data.compact_typing_map : lookup_data.compact_map;
  if (
    is_fully_read_krama(trie.kramas[head_index]) &&
    textToKramaMapIndex(
      lookup_data,
      text.substring(last_index, end_pos) + String.fromCharCode(mark_cp),
      use_typing_map
    ) !== -1
  ) {
    return head_index;
  }
  return -1;
}

/**
 * Zero-cursor streaming fast path for plain Brahmic -> Brahmic transliteration
 * (no custom rules, not Tamil-Extended, no Sinhala conjunct-enabling halant).
 */
export function transliterate_brahmic_to_brahmic_fast(
  text: string,
  from_data: ScriptData,
  to_data: ScriptData,
  use_native_numerals: boolean
): { output: string; context_length: number } {
  const from_combined = from_data.combined_char_table;
  const trie = from_data.compact_map;
  const trie_flags = trie.flags;
  const trie_single = trie.single_krama;
  const trie_kind = trie.krama_kind;
  const trie_fb_krama = trie.fallback_krama_idx;
  const trie_texts = trie.texts;
  const trie_kramas = trie.kramas;
  const dead_consonant_sign_index = from_data.dead_consonant_sign_index;
  const to_texts = to_data.krama_texts;

  let out = '';
  const len = text.length;
  let pos = 0;

  while (pos < len) {
    let cp = text.charCodeAt(pos);
    let ch_width = 1;
    if (cp >= 0xd800 && cp <= 0xdbff && pos + 1 < len) {
      const low = text.charCodeAt(pos + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        cp = ((cp - 0xd800) << 10) + (low - 0xdc00) + 0x10000;
        ch_width = 2;
      }
    }

    if (!use_native_numerals && cp >= 0x30 && cp <= 0x39) {
      out += ASCII_DIGIT_STRS[cp - 0x30];
      pos += 1;
      continue;
    }

    const raw = from_combined.getRaw(cp);
    if (raw >= DIRECT_KRAMA_FLAG) {
      if (raw < SKIP_CHAR_TAG) {
        const krama_idx = raw & 0x7fff;
        if (krama_idx < to_texts.length) out += to_texts[krama_idx];
      } else if (raw === SKIP_CHAR_TAG) {
        out += text.charAt(pos);
      } else {
        out += ch_width === 1 ? text.charAt(pos) : text.substring(pos, pos + 2);
      }
      pos += ch_width;
      continue;
    }

    // Step 1 longest-match trie walk
    let match_index = raw;
    let scan_pos = pos + ch_width;
    while ((trie_flags[match_index] & COMPACT_FLAG_HAS_TRANS) !== 0 && scan_pos < len) {
      let next_cp = text.charCodeAt(scan_pos);
      let next_width = 1;
      if (next_cp >= 0xd800 && next_cp <= 0xdbff && scan_pos + 1 < len) {
        const low = text.charCodeAt(scan_pos + 1);
        if (low >= 0xdc00 && low <= 0xdfff) {
          next_cp = ((next_cp - 0xd800) << 10) + (low - 0xdc00) + 0x10000;
          next_width = 2;
        }
      }
      const next_idx = trieNextTarget(trie, match_index, next_cp);
      if (next_idx !== -1) {
        match_index = next_idx;
        scan_pos += next_width;
      } else {
        break;
      }
    }

    if (dead_consonant_sign_index === match_index && !signHasBaseStr(from_data, text, pos)) {
      const krama_idx = kramaIndexOfChar(from_data, cp);
      if (krama_idx !== -1 && krama_idx < to_texts.length) {
        out += to_texts[krama_idx];
      } else {
        out += ch_width === 1 ? text.charAt(pos) : text.substring(pos, pos + 2);
      }
      pos += ch_width;
      continue;
    }

    pos = scan_pos;
    const sk = trie_single[match_index];
    if (sk >= 0) {
      if (sk < to_texts.length) out += to_texts[sk];
    } else {
      const kind = trie_kind[match_index];
      if (kind === KRAMA_KIND_HAS_OUTPUT) {
        const krama = trie_kramas[match_index];
        if (krama !== null) {
          for (let i = 0; i < krama.length; i++) {
            const k = krama[i];
            if (k >= 0 && k < to_texts.length) out += to_texts[k];
          }
        }
      } else if (kind === KRAMA_KIND_PREFIX_ONLY) {
        out += trie_texts[match_index];
      } else {
        const fb = trie_fb_krama[match_index];
        if (fb >= 0 && fb < to_texts.length) {
          out += to_texts[fb];
        } else {
          out += trie_texts[match_index];
        }
      }
    }
  }

  return { output: out, context_length: 0 };
}

/**
 * Zero-cursor streaming fast path for plain Other -> Brahmic transliteration
 * (both one-shot and typing mode; no custom rules, not Tamil-Extended, no Sinhala ZWJ).
 */
export function transliterate_other_to_brahmic_fast(
  text: string,
  from_data: ScriptData,
  to_data: ScriptData,
  use_native_numerals: boolean,
  include_inherent_vowel: boolean,
  typing_mode: boolean
): { output: string; context_length: number } {
  const lookup_data = typing_mode ? to_data : from_data;
  const combined = typing_mode
    ? (to_data.typing_combined_char_table ?? ensureTypingLookups(to_data, from_data))
    : from_data.combined_char_table;
  const trie = typing_mode ? to_data.compact_typing_map : from_data.compact_map;
  const trie_flags = trie.flags;
  const trie_single = trie.single_krama;
  const trie_kind = trie.krama_kind;
  const trie_fb_list = trie.fallback_list_ref;
  const trie_fb_krama = trie.fallback_krama_idx;
  const trie_custom_back = trie.custom_back_ref;
  const trie_texts = trie.texts;
  const trie_kramas = trie.kramas;

  const to_texts = to_data.krama_texts;
  const to_kinds = to_data.krama_kinds;
  const to_flags = to_data.krama_flags;
  const to_matra_idx = to_data.krama_matra_idx;
  const to_list_kinds = to_data.list_kinds;
  const to_list_matra = to_data.list_matra_idx;
  const halant = to_data.script_type === 'brahmic' ? to_data.halant : '';
  const nuqta = to_data.script_type === 'brahmic' ? (to_data.nuqta ?? null) : null;

  let prev_state = 0;
  let prev_len = 0;
  let out = '';

  const len = text.length;
  let pos = 0;

  while (pos < len) {
    let cp = text.charCodeAt(pos);
    let ch_width = 1;
    if (cp >= 0xd800 && cp <= 0xdbff && pos + 1 < len) {
      const low = text.charCodeAt(pos + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        cp = ((cp - 0xd800) << 10) + (low - 0xdc00) + 0x10000;
        ch_width = 2;
      }
    }

    if (!use_native_numerals && cp >= 0x30 && cp <= 0x39) {
      if (!include_inherent_vowel && (prev_state & PREV_KIND_MASK) === LIST_KIND_VYANJANA) {
        out += halant;
      }
      if (typing_mode) {
        prev_state = 0;
        prev_len = 0;
      } else {
        prev_state = (prev_state << 8) & 0x00ffffff;
        if (prev_len < 3) prev_len++;
      }
      out += ASCII_DIGIT_STRS[cp - 0x30];
      pos += 1;
      continue;
    }

    const raw = combined.getRaw(cp);
    if (raw >= DIRECT_KRAMA_FLAG) {
      if (raw < SKIP_CHAR_TAG) {
        const ch_slice = ch_width === 1 ? text.charAt(pos) : text.substring(pos, pos + 2);
        pos += ch_width;
        const krama_idx = raw & 0x7fff;
        const item_kind = krama_idx < to_kinds.length ? to_kinds[krama_idx] : LIST_KIND_NONE;
        const item_matra = krama_idx < to_matra_idx.length ? to_matra_idx[krama_idx] : -1;
        const is_halant = cp >= 0x80 && ch_slice === halant;
        const is_nuqta = cp >= 0x80 && nuqta !== null && ch_slice === nuqta;

        if (item_kind === LIST_KIND_ANYA) {
          if (
            (prev_state & PREV_VYANJANA_MATRA_MASK) === PREV_VYANJANA_MATRA_VAL ||
            (prev_state & PREV_VYANJANA_NUQTA_MATRA_MASK) === PREV_VYANJANA_NUQTA_MATRA_VAL
          ) {
            prev_state = 0;
            prev_len = 0;
          }
        }
        const prev_is_vy = (prev_state & PREV_KIND_MASK) === LIST_KIND_VYANJANA;
        let written = false;
        if (prev_is_vy && (item_kind === LIST_KIND_MATRA || item_kind === LIST_KIND_SVARA)) {
          if (item_kind === LIST_KIND_SVARA) {
            if (item_matra >= 0 && item_matra < to_texts.length) out += to_texts[item_matra];
          } else {
            out += ch_slice;
          }
          written = true;
        } else if (
          (!include_inherent_vowel && prev_is_vy && item_kind !== LIST_KIND_MATRA && !is_halant) ||
          (include_inherent_vowel &&
            item_kind === LIST_KIND_VYANJANA &&
            (prev_is_vy || (prev_state & PREV_VYANJANA_NUQTA_MASK) === PREV_VYANJANA_NUQTA_VAL))
        ) {
          out += halant;
        }
        if (typing_mode && item_kind !== LIST_KIND_VYANJANA) {
          prev_state = 0;
          prev_len = 0;
        } else {
          prev_state =
            ((prev_state << 8) & 0x00ffffff) | item_kind | (is_nuqta ? PREV_NUQTA_BIT : 0);
          if (prev_len < 3) prev_len++;
        }
        if (!written && krama_idx < to_texts.length) {
          out += to_texts[krama_idx];
        }
      } else if (raw === SKIP_CHAR_TAG) {
        if (!include_inherent_vowel && (prev_state & PREV_KIND_MASK) === LIST_KIND_VYANJANA) {
          out += halant;
        }
        prev_state = 0;
        prev_len = 0;
        out += text.charAt(pos);
        pos += 1;
      } else {
        const ch_slice = ch_width === 1 ? text.charAt(pos) : text.substring(pos, pos + 2);
        pos += ch_width;
        const is_halant = cp >= 0x80 && ch_slice === halant;
        if (
          !include_inherent_vowel &&
          (prev_state & PREV_KIND_MASK) === LIST_KIND_VYANJANA &&
          !is_halant
        ) {
          out += halant;
        }
        prev_state = 0;
        prev_len = 0;
        out += ch_slice;
      }
      continue;
    }

    // Step 1 longest-match trie walk
    let match_index = raw;
    let scan_pos = pos + ch_width;
    if ((trie_flags[match_index] & COMPACT_FLAG_HAS_TRANS) !== 0 && scan_pos < len) {
      const check_vowel_retraction =
        (prev_state & PREV_KIND_MASK) === LIST_KIND_VYANJANA ||
        (prev_state & PREV_VYANJANA_NUQTA_MASK) === PREV_VYANJANA_NUQTA_VAL;
      let last_valid_vowel_idx = -1;
      let last_valid_vowel_end = 0;

      while (true) {
        const has_trans = (trie_flags[match_index] & COMPACT_FLAG_HAS_TRANS) !== 0;
        if (check_vowel_retraction && (last_valid_vowel_idx !== -1 || has_trans)) {
          const sk = trie_single[match_index];
          if (sk >= 0) {
            const k = to_kinds[sk];
            if (k === LIST_KIND_SVARA || k === LIST_KIND_MATRA) {
              last_valid_vowel_idx = match_index;
              last_valid_vowel_end = scan_pos;
            } else if (last_valid_vowel_idx !== -1) {
              match_index = last_valid_vowel_idx;
              scan_pos = last_valid_vowel_end;
              break;
            }
          } else if (last_valid_vowel_idx !== -1) {
            const krama = trie_kramas[match_index];
            if (krama !== null && krama.length > 0) {
              match_index = last_valid_vowel_idx;
              scan_pos = last_valid_vowel_end;
              break;
            }
          }
        }

        if (scan_pos < len) {
          const is_multi = scan_pos > pos + ch_width;
          if (has_trans || is_multi) {
            let next_cp = text.charCodeAt(scan_pos);
            let next_width = 1;
            if (next_cp >= 0xd800 && next_cp <= 0xdbff && scan_pos + 1 < len) {
              const low = text.charCodeAt(scan_pos + 1);
              if (low >= 0xdc00 && low <= 0xdfff) {
                next_cp = ((next_cp - 0xd800) << 10) + (low - 0xdc00) + 0x10000;
                next_width = 2;
              }
            }
            if (has_trans) {
              const next_idx = trieNextTarget(trie, match_index, next_cp);
              if (next_idx !== -1) {
                match_index = next_idx;
                scan_pos += next_width;
                continue;
              }
            }
            if (is_multi && isLatinCombiningMark(next_cp)) {
              const head_idx = nfdSplitBeforeMarkedLetterStr(
                lookup_data,
                typing_mode,
                match_index,
                text,
                pos,
                scan_pos,
                next_cp
              );
              if (head_idx !== -1) {
                match_index = head_idx;
                scan_pos = pos + trie_texts[head_idx].length;
              }
            }
          }
        }
        break;
      }
    }

    const match_slice = trie_texts[match_index];
    pos = scan_pos;
    const has_next = (trie_flags[match_index] & COMPACT_FLAG_HAS_NEXT) !== 0;

    if (typing_mode) {
      const cbr = trie_custom_back[match_index];
      if (cbr >= 0 && cbr < to_data.custom_script_chars_arr.length) {
        const custom_item = to_data.custom_script_chars_arr[cbr];
        const ref = custom_item[1];
        const item_kind =
          ref !== null && ref >= 0 && ref < to_list_kinds.length
            ? to_list_kinds[ref]
            : LIST_KIND_NONE;
        const item_matra =
          ref !== null && ref >= 0 && ref < to_list_matra.length ? to_list_matra[ref] : -1;
        const is_halant = match_slice === halant;
        const is_nuqta = nuqta !== null && match_slice === nuqta;

        if (item_kind === LIST_KIND_ANYA) {
          if (
            (prev_state & PREV_VYANJANA_MATRA_MASK) === PREV_VYANJANA_MATRA_VAL ||
            (prev_state & PREV_VYANJANA_NUQTA_MATRA_MASK) === PREV_VYANJANA_NUQTA_MATRA_VAL
          ) {
            prev_state = 0;
            prev_len = 0;
          }
        }
        const prev_is_vy = (prev_state & PREV_KIND_MASK) === LIST_KIND_VYANJANA;
        if (prev_is_vy && (item_kind === LIST_KIND_MATRA || item_kind === LIST_KIND_SVARA)) {
          if (item_kind === LIST_KIND_SVARA) {
            if (item_matra >= 0 && item_matra < to_texts.length) out += to_texts[item_matra];
          } else {
            out += match_slice;
          }
        } else if (
          (!include_inherent_vowel && prev_is_vy && item_kind !== LIST_KIND_MATRA && !is_halant) ||
          (include_inherent_vowel &&
            item_kind === LIST_KIND_VYANJANA &&
            (prev_is_vy || (prev_state & PREV_VYANJANA_NUQTA_MASK) === PREV_VYANJANA_NUQTA_VAL))
        ) {
          out += halant;
        }
        if (!has_next && item_kind !== LIST_KIND_VYANJANA) {
          prev_state = 0;
          prev_len = 0;
        } else {
          prev_state =
            ((prev_state << 8) & 0x00ffffff) | item_kind | (is_nuqta ? PREV_NUQTA_BIT : 0);
          if (prev_len < 3) prev_len++;
        }
        out += custom_item[0];
        continue;
      }
    }

    const sk = trie_single[match_index];
    if (sk >= 0) {
      const fb_ref = trie_fb_list[match_index];
      let item_kind: number;
      let item_matra: number;
      if (fb_ref >= 0 && fb_ref < to_list_kinds.length) {
        item_kind = to_list_kinds[fb_ref];
        item_matra = to_list_matra[fb_ref];
      } else {
        item_kind = sk < to_kinds.length ? to_kinds[sk] : LIST_KIND_NONE;
        item_matra = sk < to_matra_idx.length ? to_matra_idx[sk] : -1;
      }
      const is_halant = sk < to_flags.length && (to_flags[sk] & KRAMA_FLAG_HALANT) !== 0;

      if (item_kind === LIST_KIND_ANYA) {
        if (
          (prev_state & PREV_VYANJANA_MATRA_MASK) === PREV_VYANJANA_MATRA_VAL ||
          (prev_state & PREV_VYANJANA_NUQTA_MATRA_MASK) === PREV_VYANJANA_NUQTA_MATRA_VAL
        ) {
          prev_state = 0;
          prev_len = 0;
        }
      }
      const prev_is_vy = (prev_state & PREV_KIND_MASK) === LIST_KIND_VYANJANA;
      let written = false;
      if (prev_is_vy && (item_kind === LIST_KIND_MATRA || item_kind === LIST_KIND_SVARA)) {
        if (item_kind === LIST_KIND_SVARA) {
          if (item_matra >= 0 && item_matra < to_texts.length) out += to_texts[item_matra];
        } else {
          out += is_halant ? halant : match_slice;
        }
        written = true;
      } else if (
        (!include_inherent_vowel && prev_is_vy && item_kind !== LIST_KIND_MATRA && !is_halant) ||
        (include_inherent_vowel &&
          item_kind === LIST_KIND_VYANJANA &&
          (prev_is_vy || (prev_state & PREV_VYANJANA_NUQTA_MASK) === PREV_VYANJANA_NUQTA_VAL))
      ) {
        out += halant;
      }
      if (typing_mode && !has_next && item_kind !== LIST_KIND_VYANJANA) {
        prev_state = 0;
        prev_len = 0;
      } else {
        prev_state = ((prev_state << 8) & 0x00ffffff) | item_kind;
        if (prev_len < 3) prev_len++;
      }
      if (!written && sk < to_texts.length) {
        out += to_texts[sk];
      }
      continue;
    }

    const kind = trie_kind[match_index];
    if (kind === KRAMA_KIND_HAS_OUTPUT) {
      const krama = trie_kramas[match_index]!;
      const fb_ref = trie_fb_list[match_index];
      let item_kind = LIST_KIND_NONE;
      let item_matra = -1;
      if (fb_ref >= 0 && fb_ref < to_list_kinds.length) {
        item_kind = to_list_kinds[fb_ref];
        item_matra = to_list_matra[fb_ref];
      } else if (krama.length > 0 && krama[0] >= 0 && krama[0] < to_kinds.length) {
        item_kind = to_kinds[krama[0]];
        item_matra = to_matra_idx[krama[0]];
      }
      const is_halant =
        krama.length === 1 &&
        krama[0] >= 0 &&
        krama[0] < to_flags.length &&
        (to_flags[krama[0]] & KRAMA_FLAG_HALANT) !== 0;

      if (item_kind === LIST_KIND_ANYA) {
        if (
          (prev_state & PREV_VYANJANA_MATRA_MASK) === PREV_VYANJANA_MATRA_VAL ||
          (prev_state & PREV_VYANJANA_NUQTA_MATRA_MASK) === PREV_VYANJANA_NUQTA_MATRA_VAL
        ) {
          prev_state = 0;
          prev_len = 0;
        }
      }
      const prev_is_vy = (prev_state & PREV_KIND_MASK) === LIST_KIND_VYANJANA;
      let written = false;
      if (prev_is_vy && (item_kind === LIST_KIND_MATRA || item_kind === LIST_KIND_SVARA)) {
        if (item_kind === LIST_KIND_SVARA) {
          if (item_matra >= 0 && item_matra < to_texts.length) out += to_texts[item_matra];
        } else {
          out += is_halant ? halant : match_slice;
        }
        written = true;
      } else if (
        (!include_inherent_vowel && prev_is_vy && item_kind !== LIST_KIND_MATRA && !is_halant) ||
        (include_inherent_vowel &&
          item_kind === LIST_KIND_VYANJANA &&
          (prev_is_vy || (prev_state & PREV_VYANJANA_NUQTA_MASK) === PREV_VYANJANA_NUQTA_VAL))
      ) {
        out += halant;
      }
      if (typing_mode && !has_next && item_kind !== LIST_KIND_VYANJANA) {
        prev_state = 0;
        prev_len = 0;
      } else {
        prev_state = ((prev_state << 8) & 0x00ffffff) | item_kind;
        if (prev_len < 3) prev_len++;
      }
      if (!written) {
        for (let i = 0; i < krama.length; i++) {
          const k = krama[i];
          if (k >= 0 && k < to_texts.length) out += to_texts[k];
        }
      }
    } else if (kind === KRAMA_KIND_PREFIX_ONLY) {
      if (!include_inherent_vowel && (prev_state & PREV_KIND_MASK) === LIST_KIND_VYANJANA) {
        out += halant;
      }
      if (typing_mode && has_next) {
        prev_state = (prev_state << 8) & 0x00ffffff;
        if (prev_len < 3) prev_len++;
      } else {
        prev_state = 0;
        prev_len = 0;
      }
      out += match_slice;
    } else {
      const fb = trie_fb_krama[match_index];
      if (fb >= 0 && fb < to_kinds.length) {
        const item_kind = to_kinds[fb];
        const item_matra = to_matra_idx[fb];
        if (item_kind === LIST_KIND_ANYA) {
          if (
            (prev_state & PREV_VYANJANA_MATRA_MASK) === PREV_VYANJANA_MATRA_VAL ||
            (prev_state & PREV_VYANJANA_NUQTA_MATRA_MASK) === PREV_VYANJANA_NUQTA_MATRA_VAL
          ) {
            prev_state = 0;
            prev_len = 0;
          }
        }
        const prev_is_vy = (prev_state & PREV_KIND_MASK) === LIST_KIND_VYANJANA;
        let written = false;
        if (prev_is_vy && (item_kind === LIST_KIND_MATRA || item_kind === LIST_KIND_SVARA)) {
          if (item_kind === LIST_KIND_SVARA) {
            if (item_matra >= 0 && item_matra < to_texts.length) out += to_texts[item_matra];
          } else {
            out += match_slice;
          }
          written = true;
        } else if (
          (!include_inherent_vowel && prev_is_vy && item_kind !== LIST_KIND_MATRA) ||
          (include_inherent_vowel &&
            item_kind === LIST_KIND_VYANJANA &&
            (prev_is_vy || (prev_state & PREV_VYANJANA_NUQTA_MASK) === PREV_VYANJANA_NUQTA_VAL))
        ) {
          out += halant;
        }
        if (typing_mode && item_kind !== LIST_KIND_VYANJANA) {
          prev_state = 0;
          prev_len = 0;
        } else {
          prev_state = ((prev_state << 8) & 0x00ffffff) | item_kind;
          if (prev_len < 3) prev_len++;
        }
        if (!written && fb < to_texts.length) {
          out += to_texts[fb];
        }
      } else {
        if (!include_inherent_vowel && (prev_state & PREV_KIND_MASK) === LIST_KIND_VYANJANA) {
          out += halant;
        }
        prev_state = 0;
        prev_len = 0;
        out += match_slice;
      }
    }
  }

  // Flush pending halant for a trailing vyanjana.
  if (!include_inherent_vowel && (prev_state & PREV_KIND_MASK) === LIST_KIND_VYANJANA) {
    out += halant;
  }

  return { output: out, context_length: prev_len };
}

/**
 * Zero-cursor streaming fast path for plain Brahmic -> Other transliteration
 * (no custom rules, not Tamil-Extended, no preserve_specific_chars).
 */
export function transliterate_brahmic_to_other_fast(
  text: string,
  from_data: ScriptData,
  to_data: ScriptData,
  use_native_numerals: boolean
): { output: string; context_length: number } {
  const from_combined = from_data.combined_char_table;
  const trie = from_data.compact_map;
  const trie_flags = trie.flags;
  const trie_single = trie.single_krama;
  const trie_kind = trie.krama_kind;
  const trie_fb_list = trie.fallback_list_ref;
  const trie_fb_krama = trie.fallback_krama_idx;
  const trie_texts = trie.texts;
  const trie_kramas = trie.kramas;

  const from_kinds = from_data.krama_kinds;
  const from_flags = from_data.krama_flags;
  const from_list_kinds = from_data.list_kinds;
  const to_texts = to_data.krama_texts;
  const dead_consonant_sign_index = from_data.dead_consonant_sign_index;
  const halant = from_data.script_type === 'brahmic' ? from_data.halant : '';
  const nuqta = from_data.script_type === 'brahmic' ? (from_data.nuqta ?? null) : null;
  const schwa = to_data.script_type === 'other' ? to_data.schwa_character : '';

  let prev_state = 0;
  let prev_len = 0;
  let out = '';

  const len = text.length;
  let pos = 0;

  while (pos < len) {
    let cp = text.charCodeAt(pos);
    let ch_width = 1;
    if (cp >= 0xd800 && cp <= 0xdbff && pos + 1 < len) {
      const low = text.charCodeAt(pos + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        cp = ((cp - 0xd800) << 10) + (low - 0xdc00) + 0x10000;
        ch_width = 2;
      }
    }

    if (!use_native_numerals && cp >= 0x30 && cp <= 0x39) {
      if (
        (prev_state & PREV_KIND_MASK) === LIST_KIND_VYANJANA ||
        (prev_state & PREV_VYANJANA_NUQTA_MASK) === PREV_VYANJANA_NUQTA_VAL
      ) {
        out += schwa;
      }
      prev_state = (prev_state << 8) & 0x00ffffff;
      if (prev_len < 3) prev_len++;
      out += ASCII_DIGIT_STRS[cp - 0x30];
      pos += 1;
      continue;
    }

    const raw = from_combined.getRaw(cp);
    if (raw >= DIRECT_KRAMA_FLAG) {
      if (raw < SKIP_CHAR_TAG) {
        pos += ch_width;
        const krama_idx = raw & 0x7fff;
        const item_kind = krama_idx < from_kinds.length ? from_kinds[krama_idx] : LIST_KIND_NONE;
        const kf = krama_idx < from_flags.length ? from_flags[krama_idx] : 0;
        const is_halant = (kf & KRAMA_FLAG_HALANT) !== 0;
        const is_nuqta = (kf & KRAMA_FLAG_NUQTA) !== 0;

        if (item_kind === LIST_KIND_ANYA) {
          if (
            (prev_state & PREV_VYANJANA_MATRA_MASK) === PREV_VYANJANA_MATRA_VAL ||
            (prev_state & PREV_VYANJANA_NUQTA_MATRA_MASK) === PREV_VYANJANA_NUQTA_MATRA_VAL
          ) {
            prev_state = 0;
            prev_len = 0;
          }
        }
        if (
          item_kind !== LIST_KIND_MATRA &&
          !is_halant &&
          !is_nuqta &&
          ((prev_state & PREV_KIND_MASK) === LIST_KIND_VYANJANA ||
            (prev_state & PREV_VYANJANA_NUQTA_MASK) === PREV_VYANJANA_NUQTA_VAL)
        ) {
          out += schwa;
        }
        prev_state = ((prev_state << 8) & 0x00ffffff) | item_kind | (is_nuqta ? PREV_NUQTA_BIT : 0);
        if (prev_len < 3) prev_len++;
        if (krama_idx < to_texts.length) out += to_texts[krama_idx];
      } else if (raw === SKIP_CHAR_TAG) {
        if (
          (prev_state & PREV_KIND_MASK) === LIST_KIND_VYANJANA ||
          (prev_state & PREV_VYANJANA_NUQTA_MASK) === PREV_VYANJANA_NUQTA_VAL
        ) {
          out += schwa;
        }
        prev_state = 0;
        prev_len = 0;
        out += text.charAt(pos);
        pos += 1;
      } else {
        const ch_slice = ch_width === 1 ? text.charAt(pos) : text.substring(pos, pos + 2);
        pos += ch_width;
        if (cp !== 0x200d && cp !== 0x200c) {
          const is_halant = ch_slice === halant;
          const is_nuqta = nuqta !== null && ch_slice === nuqta;
          if (
            !is_halant &&
            !is_nuqta &&
            ((prev_state & PREV_KIND_MASK) === LIST_KIND_VYANJANA ||
              (prev_state & PREV_VYANJANA_NUQTA_MASK) === PREV_VYANJANA_NUQTA_VAL)
          ) {
            out += schwa;
          }
          prev_state = 0;
          prev_len = 0;
          out += ch_slice;
        }
      }
      continue;
    }

    // Step 1 longest-match trie walk
    let match_index = raw;
    let scan_pos = pos + ch_width;
    while ((trie_flags[match_index] & COMPACT_FLAG_HAS_TRANS) !== 0 && scan_pos < len) {
      let next_cp = text.charCodeAt(scan_pos);
      let next_width = 1;
      if (next_cp >= 0xd800 && next_cp <= 0xdbff && scan_pos + 1 < len) {
        const low = text.charCodeAt(scan_pos + 1);
        if (low >= 0xdc00 && low <= 0xdfff) {
          next_cp = ((next_cp - 0xd800) << 10) + (low - 0xdc00) + 0x10000;
          next_width = 2;
        }
      }
      const next_idx = trieNextTarget(trie, match_index, next_cp);
      if (next_idx !== -1) {
        match_index = next_idx;
        scan_pos += next_width;
      } else {
        break;
      }
    }

    if (dead_consonant_sign_index === match_index && !signHasBaseStr(from_data, text, pos)) {
      const ch_slice = ch_width === 1 ? text.charAt(pos) : text.substring(pos, pos + 2);
      pos += ch_width;
      const krama_idx = kramaIndexOfChar(from_data, cp);
      if (krama_idx !== -1) {
        const item_kind = krama_idx < from_kinds.length ? from_kinds[krama_idx] : LIST_KIND_NONE;
        const kf = krama_idx < from_flags.length ? from_flags[krama_idx] : 0;
        const is_halant = (kf & KRAMA_FLAG_HALANT) !== 0;
        const is_nuqta = (kf & KRAMA_FLAG_NUQTA) !== 0;
        if (item_kind === LIST_KIND_ANYA) {
          if (
            (prev_state & PREV_VYANJANA_MATRA_MASK) === PREV_VYANJANA_MATRA_VAL ||
            (prev_state & PREV_VYANJANA_NUQTA_MATRA_MASK) === PREV_VYANJANA_NUQTA_MATRA_VAL
          ) {
            prev_state = 0;
            prev_len = 0;
          }
        }
        if (
          item_kind !== LIST_KIND_MATRA &&
          !is_halant &&
          !is_nuqta &&
          ((prev_state & PREV_KIND_MASK) === LIST_KIND_VYANJANA ||
            (prev_state & PREV_VYANJANA_NUQTA_MASK) === PREV_VYANJANA_NUQTA_VAL)
        ) {
          out += schwa;
        }
        prev_state = ((prev_state << 8) & 0x00ffffff) | item_kind | (is_nuqta ? PREV_NUQTA_BIT : 0);
        if (prev_len < 3) prev_len++;
        if (krama_idx < to_texts.length) out += to_texts[krama_idx];
      } else if (cp !== 0x200d && cp !== 0x200c) {
        const is_halant = ch_slice === halant;
        const is_nuqta = nuqta !== null && ch_slice === nuqta;
        if (
          !is_halant &&
          !is_nuqta &&
          ((prev_state & PREV_KIND_MASK) === LIST_KIND_VYANJANA ||
            (prev_state & PREV_VYANJANA_NUQTA_MASK) === PREV_VYANJANA_NUQTA_VAL)
        ) {
          out += schwa;
        }
        prev_state = 0;
        prev_len = 0;
        out += ch_slice;
      }
      continue;
    }

    pos = scan_pos;
    const matched_text = trie_texts[match_index];
    const sk = trie_single[match_index];
    if (sk >= 0) {
      const fb_ref = trie_fb_list[match_index];
      const item_kind =
        fb_ref >= 0 && fb_ref < from_list_kinds.length
          ? from_list_kinds[fb_ref]
          : sk < from_kinds.length
            ? from_kinds[sk]
            : LIST_KIND_NONE;
      const kf = sk < from_flags.length ? from_flags[sk] : 0;
      const is_halant = (kf & KRAMA_FLAG_HALANT) !== 0 || matched_text === halant;
      const is_nuqta = (kf & KRAMA_FLAG_NUQTA) !== 0 || (nuqta !== null && matched_text === nuqta);

      if (item_kind === LIST_KIND_ANYA) {
        if (
          (prev_state & PREV_VYANJANA_MATRA_MASK) === PREV_VYANJANA_MATRA_VAL ||
          (prev_state & PREV_VYANJANA_NUQTA_MATRA_MASK) === PREV_VYANJANA_NUQTA_MATRA_VAL
        ) {
          prev_state = 0;
          prev_len = 0;
        }
      }
      if (
        item_kind !== LIST_KIND_MATRA &&
        !is_halant &&
        !is_nuqta &&
        ((prev_state & PREV_KIND_MASK) === LIST_KIND_VYANJANA ||
          (prev_state & PREV_VYANJANA_NUQTA_MASK) === PREV_VYANJANA_NUQTA_VAL)
      ) {
        out += schwa;
      }
      prev_state = ((prev_state << 8) & 0x00ffffff) | item_kind | (is_nuqta ? PREV_NUQTA_BIT : 0);
      if (prev_len < 3) prev_len++;
      if (sk < to_texts.length) out += to_texts[sk];
      continue;
    }

    const kind = trie_kind[match_index];
    if (kind === KRAMA_KIND_HAS_OUTPUT) {
      const krama = trie_kramas[match_index]!;
      const fb_ref = trie_fb_list[match_index];
      let item_kind = LIST_KIND_NONE;
      if (fb_ref >= 0 && fb_ref < from_list_kinds.length) {
        item_kind = from_list_kinds[fb_ref];
      } else if (krama.length > 0 && krama[0] >= 0 && krama[0] < from_kinds.length) {
        item_kind = from_kinds[krama[0]];
      }
      const is_halant =
        (krama.length === 1 &&
          krama[0] >= 0 &&
          krama[0] < from_flags.length &&
          (from_flags[krama[0]] & KRAMA_FLAG_HALANT) !== 0) ||
        matched_text === halant;
      const is_nuqta = nuqta !== null && matched_text === nuqta;

      if (item_kind === LIST_KIND_ANYA) {
        if (
          (prev_state & PREV_VYANJANA_MATRA_MASK) === PREV_VYANJANA_MATRA_VAL ||
          (prev_state & PREV_VYANJANA_NUQTA_MATRA_MASK) === PREV_VYANJANA_NUQTA_MATRA_VAL
        ) {
          prev_state = 0;
          prev_len = 0;
        }
      }
      if (
        item_kind !== LIST_KIND_MATRA &&
        !is_halant &&
        !is_nuqta &&
        ((prev_state & PREV_KIND_MASK) === LIST_KIND_VYANJANA ||
          (prev_state & PREV_VYANJANA_NUQTA_MASK) === PREV_VYANJANA_NUQTA_VAL)
      ) {
        out += schwa;
      }
      prev_state = ((prev_state << 8) & 0x00ffffff) | item_kind | (is_nuqta ? PREV_NUQTA_BIT : 0);
      if (prev_len < 3) prev_len++;
      for (let i = 0; i < krama.length; i++) {
        const k = krama[i];
        if (k >= 0 && k < to_texts.length) out += to_texts[k];
      }
    } else if (kind === KRAMA_KIND_PREFIX_ONLY) {
      const is_halant = matched_text === halant;
      const is_nuqta = nuqta !== null && matched_text === nuqta;
      if (
        !is_halant &&
        !is_nuqta &&
        ((prev_state & PREV_KIND_MASK) === LIST_KIND_VYANJANA ||
          (prev_state & PREV_VYANJANA_NUQTA_MASK) === PREV_VYANJANA_NUQTA_VAL)
      ) {
        out += schwa;
      }
      prev_state = 0;
      prev_len = 0;
      out += matched_text;
    } else {
      const fb = trie_fb_krama[match_index];
      if (fb >= 0) {
        const item_kind = fb < from_kinds.length ? from_kinds[fb] : LIST_KIND_NONE;
        const kf = fb < from_flags.length ? from_flags[fb] : 0;
        const is_halant = (kf & KRAMA_FLAG_HALANT) !== 0;
        const is_nuqta = (kf & KRAMA_FLAG_NUQTA) !== 0;
        if (item_kind === LIST_KIND_ANYA) {
          if (
            (prev_state & PREV_VYANJANA_MATRA_MASK) === PREV_VYANJANA_MATRA_VAL ||
            (prev_state & PREV_VYANJANA_NUQTA_MATRA_MASK) === PREV_VYANJANA_NUQTA_MATRA_VAL
          ) {
            prev_state = 0;
            prev_len = 0;
          }
        }
        if (
          item_kind !== LIST_KIND_MATRA &&
          !is_halant &&
          !is_nuqta &&
          ((prev_state & PREV_KIND_MASK) === LIST_KIND_VYANJANA ||
            (prev_state & PREV_VYANJANA_NUQTA_MASK) === PREV_VYANJANA_NUQTA_VAL)
        ) {
          out += schwa;
        }
        prev_state = ((prev_state << 8) & 0x00ffffff) | item_kind | (is_nuqta ? PREV_NUQTA_BIT : 0);
        if (prev_len < 3) prev_len++;
        if (fb < to_texts.length) out += to_texts[fb];
      } else if (matched_text !== ZWJ && matched_text !== ZWNJ) {
        const is_halant = matched_text === halant;
        const is_nuqta = nuqta !== null && matched_text === nuqta;
        if (
          !is_halant &&
          !is_nuqta &&
          ((prev_state & PREV_KIND_MASK) === LIST_KIND_VYANJANA ||
            (prev_state & PREV_VYANJANA_NUQTA_MASK) === PREV_VYANJANA_NUQTA_VAL)
        ) {
          out += schwa;
        }
        prev_state = 0;
        prev_len = 0;
        out += matched_text;
      }
    }
  }

  // Flush pending schwa for a trailing vyanjana.
  if (
    (prev_state & PREV_KIND_MASK) === LIST_KIND_VYANJANA ||
    (prev_state & PREV_VYANJANA_NUQTA_MASK) === PREV_VYANJANA_NUQTA_VAL
  ) {
    out += schwa;
  }

  return { output: out, context_length: prev_len };
}
