/**
 * The streaming fast paths: plain transliterations (no custom rules, not from Tamil-Extended, no
 * Sinhala conjunct-enabling halant) read the input string and write the output units directly,
 * with no cursor or context object. They are tested against the generic path
 * (`transliterate_text_core_generic`), which stays the reference of the behaviour.
 *
 * Both have the same two parts:
 *
 * - A loop for the usual characters, the ones that are read on their own and written as one krama.
 *   What to do with a character is one number of the action table of the script (`usual_chars.ts`),
 *   and one check tells if the next character could make a longer text with it.
 * - A step for everything else, which is always right (the loop only makes the usual case fast).
 *
 * The state of the running call is in the variables of this module (the calls are synchronous and
 * never nested): the steps are split into functions without passing or returning objects.
 */
import {
  COMPACT_FLAG_HAS_NEXT,
  COMPACT_FLAG_HAS_TRANS,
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
  COPY,
  ENDS_SYLLABLE,
  IS_ASCII_DIGIT,
  IS_VYANJANA,
  KRAMA_SHIFT,
  NEXT_1_SHIFT,
  NEXT_NO_INDEX,
  NO_INDEX,
  SLOW,
  usual_chars_of
} from '../utils/get_script_data/usual_chars';
import {
  isLatinCombiningMark,
  isTaExtSuperscriptTailCp,
  isVedicSvaraTailCp,
  isWordCp,
  is_fully_read_krama,
  kramaIndexOfChar,
  textToKramaMapIndex,
  trie_next_target,
  OM_KRAMA_INDEX
} from './helpers';
import { ROOM, grow_out, out, out_text } from './output_buffer';

const KIND_MASK = 0x0f;
const NUQTA_BIT = 0x10;
const VYANJANA_NUQTA_MASK = (KIND_MASK << 8) | NUQTA_BIT;
const VYANJANA_NUQTA = (LIST_KIND_VYANJANA << 8) | NUQTA_BIT;
const VYANJANA_MATRA_MASK = (KIND_MASK << 8) | KIND_MASK;
const VYANJANA_MATRA = (LIST_KIND_VYANJANA << 8) | LIST_KIND_MATRA;
const VYANJANA_NUQTA_MATRA_MASK = (KIND_MASK << 16) | (NUQTA_BIT << 8) | KIND_MASK;
const VYANJANA_NUQTA_MATRA = (LIST_KIND_VYANJANA << 16) | (NUQTA_BIT << 8) | LIST_KIND_MATRA;

/** where the next unit of the output goes */
let at = 0;
/** the target script, whose texts are written */
let to: ScriptData;
let to_brahmic = false;
/** Tamil-Extended: a mAtrA, halant or Vedic svara goes before the superscript just written */
let to_tamil_ext = false;
/** what joins the items: the halant (to a brahmic script), else the inherent vowel */
let joiner = '';
/** The last items read, as in `prev_context_builder`: a byte each, the last one the lowest */
let prev_state = 0;
let prev_len = 0;
let typing = false;
let include_inherent_vowel = false;

function start_output(to_data: ScriptData) {
  at = 0;
  to = to_data;
  to_brahmic = to_data.script_type === 'brahmic';
  to_tamil_ext = to_data.script_name === 'Tamil-Extended';
  joiner = to_data.script_type === 'brahmic' ? to_data.halant : to_data.schwa_character;
  prev_state = 0;
  prev_len = 0;
}

function make_room(additional: number) {
  if (at + additional > out.length) grow_out(at, additional);
}

function put_text(text: string) {
  make_room(text.length + ROOM);
  for (let i = 0; i < text.length; i++) out[at++] = text.charCodeAt(i);
}

/** The text of the krama `index` of the target script, nothing if there is none (`-1`) */
function put_krama(index: number) {
  if (index < 0) return;
  make_room(ROOM);
  const length = to.krama_lengths[index];
  for (let i = 0; i < length; i++) out[at++] = to.krama_units[(index << 3) + i];
}

const ends_with_superscript = () => at > 0 && isTaExtSuperscriptTailCp(out[at - 1]);

/**
 * To Tamil-Extended, after an item was written from `start` on: if a superscript is before it, a
 * mAtrA / halant or a Vedic svara goes before the superscript, and of a mAtrA which starts with
 * the halant (்ரு²) only that.
 */
function move_before_superscript(start: number, kind: number) {
  if (!to_tamil_ext || start === 0 || at === start) return;
  const superscript = out[start - 1];
  if (!isTaExtSuperscriptTailCp(superscript)) return;
  const starts_with_halant = out[start] === joiner.charCodeAt(0);
  if (starts_with_halant && (kind === LIST_KIND_MATRA || at === start + 1)) {
    out[start - 1] = out[start];
    out[start] = superscript;
  } else if (kind === LIST_KIND_MATRA || isVedicSvaraTailCp(out[at - 1])) {
    out.copyWithin(start - 1, start, at);
    out[at - 1] = superscript;
  }
}

/** `put_krama` of an item of its own */
function put_krama_item(index: number) {
  const start = at;
  put_krama(index);
  move_before_superscript(start, to.krama_kinds[index]);
}

const ends_with_vyanjana = () =>
  (prev_state & KIND_MASK) === LIST_KIND_VYANJANA ||
  (prev_state & VYANJANA_NUQTA_MASK) === VYANJANA_NUQTA;

function clear_context() {
  prev_state = 0;
  prev_len = 0;
}

/**
 * Before an item is written (`prev_context_cleanup` of the generic path): writes what the vyanjana
 * before it still needs, the halant (a brahmic target) or the item itself as its mAtrA, then adds
 * the item to the context.
 *
 * @param matra the krama of the mAtrA of a svara, `-1` if none
 * @param text what is written for a mAtrA
 * @param has_next longer keys start with this one (typing)
 * @param keeps_context typing into Tamil-Extended: the item ends with a superscript
 * @returns `true` if the item is written
 */
function join(
  kind: number,
  matra: number,
  text: string,
  is_halant: boolean,
  is_nuqta: boolean,
  has_next: boolean,
  keeps_context: boolean = false
): boolean {
  if (
    kind === LIST_KIND_ANYA &&
    ((prev_state & VYANJANA_MATRA_MASK) === VYANJANA_MATRA ||
      (prev_state & VYANJANA_NUQTA_MATRA_MASK) === VYANJANA_NUQTA_MATRA)
  )
    clear_context();
  let written = false;
  if (to_brahmic) {
    const after_vyanjana = (prev_state & KIND_MASK) === LIST_KIND_VYANJANA;
    const start = at;
    if (after_vyanjana && (kind === LIST_KIND_MATRA || kind === LIST_KIND_SVARA)) {
      if (kind === LIST_KIND_SVARA) put_krama(matra);
      else put_text(text);
      written = true;
    } else if (
      include_inherent_vowel
        ? kind === LIST_KIND_VYANJANA && ends_with_vyanjana()
        : after_vyanjana && kind !== LIST_KIND_MATRA && !is_halant
    ) {
      put_text(joiner);
    }
    move_before_superscript(start, LIST_KIND_MATRA);
  }
  if (
    typing &&
    !has_next &&
    kind !== LIST_KIND_VYANJANA &&
    !(to_tamil_ext && (keeps_context || ends_with_superscript()))
  ) {
    clear_context();
  } else {
    prev_state = ((prev_state << 8) & 0x00ffffff) | kind | (is_nuqta ? NUQTA_BIT : 0);
    if (prev_len < 3) prev_len++;
  }
  return written;
}

/** the end of the last match: `match_text` sets it and returns the entry */
let match_end = 0;

/** Follows the transitions of the entry `index` of `trie` (read up to `pos`) to the longest text */
function walk(trie: CompactTrie, text: string, index: number, pos: number): number {
  while ((trie.flags[index] & COMPACT_FLAG_HAS_TRANS) !== 0 && pos < text.length) {
    const cp = text.codePointAt(pos)!;
    const next = trie_next_target(trie, index, cp);
    if (next === -1) break;
    index = next;
    pos += cp > 0xffff ? 2 : 1;
  }
  match_end = pos;
  return index;
}

/** index of the character before `index` */
const prev_index = (text: string, index: number): number =>
  index > 1 && text.codePointAt(index - 2)! > 0xffff ? index - 2 : index - 1;

// ---------------------------------------------------------------------------------------------
// From a brahmic script
// ---------------------------------------------------------------------------------------------

/** The generic `sign_has_base` (`matcher.ts`) on a string */
function sign_has_base(script_data: ScriptData, text: string, pos: number): boolean {
  let end = pos;
  let prev = prev_index(text, end);
  while (prev >= 0 && isVedicSvaraTailCp(text.codePointAt(prev)!)) {
    end = prev;
    prev = prev_index(text, end);
  }
  if (prev < 0) return false;
  let krama_index = kramaIndexOfChar(script_data, text.codePointAt(prev)!);
  if (krama_index === -1 && prev > 0) {
    const index = textToKramaMapIndex(script_data, text.substring(prev_index(text, prev), end));
    krama_index = script_data.compact_map.kramas[index]?.at(-1) ?? -1;
  }
  const kind = script_data.krama_kinds[krama_index];
  return kind === LIST_KIND_VYANJANA || kind === LIST_KIND_SVARA || kind === LIST_KIND_MATRA;
}

/** brahmic -> other, what the inherent vowel depends on: the last item is not a vyanjana (`0`), is
 * one (`1`), or is the nuqta of one (`2`) */
let base = 0;

/** brahmic -> other: the inherent vowel of the vyanjana before, if the item does not replace it */
function join_from_brahmic(kind: number, is_halant: boolean, is_nuqta: boolean) {
  if (to_brahmic) return;
  if (base !== 0 && kind !== LIST_KIND_MATRA && !is_halant && !is_nuqta) put_text(joiner);
  base = kind === LIST_KIND_VYANJANA ? 1 : is_nuqta && base === 1 ? 2 : 0;
}

/** One step from a brahmic script at `pos`, any case. Returns the position after it. */
function step_from_brahmic(
  text: string,
  pos: number,
  from: ScriptData,
  use_native_numerals: boolean
): number {
  const cp = text.codePointAt(pos)!;
  const end = pos + (cp > 0xffff ? 2 : 1);
  const raw = from.combined_char_table.getRaw(cp);
  let krama_index = -1;
  let kind = LIST_KIND_NONE;
  let next = end;

  if (raw >= SKIP_CHAR_TAG || (!use_native_numerals && cp >= 0x30 && cp <= 0x39)) {
    // copied
  } else if (raw >= DIRECT_KRAMA_FLAG) {
    krama_index = raw & 0x7fff;
  } else {
    const trie = from.compact_map;
    const index = walk(trie, text, raw, end);
    if (index === from.dead_consonant_sign_index && !sign_has_base(from, text, pos)) {
      // Tamil ம் without a syllable to go with: only the consonant is read here
      krama_index = kramaIndexOfChar(from, cp);
    } else {
      next = match_end;
      kind = trie.fallback_kind[index];
      krama_index =
        trie.single_krama[index] >= 0 ? trie.single_krama[index] : trie.fallback_krama_idx[index];
      const krama = trie.kramas[index];
      if (krama_index < 0 && krama !== null && krama.length > 0) {
        join_from_brahmic(kind || from.krama_kinds[krama[0]], false, false);
        const start = at;
        for (let i = 0; i < krama.length; i++) put_krama(krama[i]);
        move_before_superscript(start, to.krama_kinds[krama[krama.length - 1]]);
        return next;
      }
    }
  }

  if (krama_index >= 0) {
    const flags = from.krama_flags[krama_index];
    join_from_brahmic(
      kind || from.krama_kinds[krama_index],
      (flags & KRAMA_FLAG_HALANT) !== 0,
      (flags & KRAMA_FLAG_NUQTA) !== 0
    );
    put_krama_item(krama_index);
  } else if (to_brahmic || (cp !== 0x200d && cp !== 0x200c)) {
    // (a ZWJ / ZWNJ is not written in an `other` script and does not end the syllable, see
    // `emit_unknown_char`)
    join_from_brahmic(LIST_KIND_NONE, false, false);
    put_text(text.substring(pos, next));
  }
  return next;
}

/** Plain Brahmic -> Brahmic and Brahmic -> Other (not with the preserve specific chars option) */
export function transliterate_from_brahmic_fast(
  text: string,
  from: ScriptData,
  to_data: ScriptData,
  use_native_numerals: boolean
): string {
  start_output(to_data);
  base = 0;
  const { items, block_id } = usual_chars_of(from);
  const slow_bits = use_native_numerals ? SLOW : SLOW | IS_ASCII_DIGIT;
  const { single_units, krama_units, krama_lengths } = to_data;
  // (locals: in the loop the variables of the module are read from memory every time, and a
  // character that can be one of them is not a plain integer for the engine)
  const inherent_vowel = to_brahmic ? 0 : joiner.charCodeAt(0);
  const is_tamil_ext = to_tamil_ext;
  const vyanjana_bit = IS_VYANJANA;
  const last = text.length - 1;
  make_room(text.length * 2 + ROOM);

  let pos = 0;
  while (pos <= last) {
    // The usual characters (`p`, `b`: locals of the loop for `at` and `base`)
    if (!(is_tamil_ext && ends_with_superscript())) {
      const o = out;
      const limit = o.length - ROOM;
      let p = at;
      let b = base;
      let c = text.charCodeAt(pos);
      let index = c < 0x80 ? c : c >> 7 === block_id ? (c & 0x7f) | 0x80 : NO_INDEX;
      while (pos <= last && p <= limit) {
        const item = items[index];
        const next = pos < last ? text.charCodeAt(pos + 1) : 0xffff; // (no index, not a mark)
        index = next < 0x80 ? next : next >> 7 === block_id ? (next & 0x7f) | 0x80 : NO_INDEX;
        if (
          index === (item & 0xff) ||
          index === ((item >> NEXT_1_SHIFT) & 0xff) ||
          (item & (slow_bits | ((index << 18) & NEXT_NO_INDEX))) !== 0
        )
          break;
        if (inherent_vowel !== 0) {
          if (b !== 0 && (item & ENDS_SYLLABLE) !== 0) o[p++] = inherent_vowel;
          b = item & vyanjana_bit;
        }
        pos++;
        if ((item & COPY) !== 0) {
          o[p++] = c;
        } else {
          const krama_index = (item >> KRAMA_SHIFT) & 0xff;
          const single = single_units[krama_index];
          if (single !== 0) {
            o[p++] = single;
          } else {
            const length = krama_lengths[krama_index];
            for (let i = 0; i < length; i++) o[p + i] = krama_units[(krama_index << 3) + i];
            p += length;
            if (is_tamil_ext && isTaExtSuperscriptTailCp(o[p - 1])) break;
          }
        }
        c = next;
      }
      at = p;
      base = b === 0 ? 0 : b === 2 ? 2 : 1;
      if (pos > last) break;
      if (p > limit) {
        make_room(ROOM);
        continue;
      }
    }
    pos = step_from_brahmic(text, pos, from, use_native_numerals);
  }
  if (base !== 0) put_text(joiner); // the inherent vowel of a last vyanjana
  return out_text(0, at);
}

// ---------------------------------------------------------------------------------------------
// From an `other` script (typing too)
// ---------------------------------------------------------------------------------------------

/**
 * After a vyanjana, a match that starts with a vowel and then becomes something else (`kAUM`: `A`
 * `AU` `AUM` = ॐ) is read only up to that vowel.
 * @returns the entry of the vowel (its end is in `match_end`), `-1` if the match is kept
 */
function retract_to_vowel(trie: CompactTrie, text: string, pos: number, index: number): number {
  const end = match_end;
  let vowel = -1;
  let vowel_end = 0;
  while (true) {
    const single = trie.single_krama[index];
    const kind = single >= 0 ? to.krama_kinds[single] : LIST_KIND_NONE;
    if (kind === LIST_KIND_SVARA || kind === LIST_KIND_MATRA) {
      vowel = index;
      vowel_end = pos;
    } else if (vowel !== -1 && trie.kramas[index]?.length) {
      match_end = vowel_end;
      return vowel;
    }
    if (pos >= end) return -1;
    const cp = text.codePointAt(pos)!;
    index = trie_next_target(trie, index, cp);
    pos += cp > 0xffff ? 2 : 1;
  }
}

/** The generic `nfd_split_before_marked_letter` (`matcher.ts`) on a string */
function split_before_mark(
  lookup_data: ScriptData,
  trie: CompactTrie,
  text: string,
  pos: number
): number {
  const last = prev_index(text, match_end);
  const head = textToKramaMapIndex(lookup_data, text.substring(pos, last), typing);
  return head !== -1 &&
    is_fully_read_krama(trie.kramas[head]) &&
    textToKramaMapIndex(lookup_data, text.substring(last, match_end + 1), typing) !== -1
    ? head
    : -1;
}

/** The generic `split_om_inside_word` (`matcher.ts`): the longest read part of the text of ॐ */
function split_om(lookup_data: ScriptData, trie: CompactTrie, index: number): number {
  const om = trie.texts[index];
  for (let end = prev_index(om, om.length); end > 0; end = prev_index(om, end)) {
    const part = textToKramaMapIndex(lookup_data, om.substring(0, end), typing);
    if (part !== -1 && is_fully_read_krama(trie.kramas[part])) return part;
  }
  return index;
}

/** Whether the text from `resume_pos` on starts inside a word (typing: the text before it is not
 * in the input any more) */
let starts_in_word = false;
let om_only_at_word_start = false;
/** Typing: a match got to the end of the text (see `track_checkpoint`) */
let reached_end = false;

/** One step from an `other` script at `pos`, any case. Returns the position after it. */
function step_from_other(
  text: string,
  pos: number,
  from: ScriptData,
  use_native_numerals: boolean
): number {
  const lookup_data = typing ? to : from;
  const cp = text.codePointAt(pos)!;
  const end = pos + (cp > 0xffff ? 2 : 1);
  if (!use_native_numerals && cp >= 0x30 && cp <= 0x39) {
    join(LIST_KIND_NONE, -1, '', false, false, false);
    put_text(text[pos]);
    return end;
  }
  const raw = (typing ? to.typing_combined_char_table! : from.combined_char_table).getRaw(cp);
  if (raw >= DIRECT_KRAMA_FLAG) {
    const char = text.substring(pos, end);
    const is_halant = to_brahmic && char === joiner;
    if (raw >= SKIP_CHAR_TAG) {
      join(LIST_KIND_NONE, -1, char, is_halant, false, false);
      clear_context();
      put_text(char);
    } else {
      // read in the krama texts (Step 2)
      const krama_index = raw & 0x7fff;
      const is_nuqta = to.script_type === 'brahmic' && char === to.nuqta;
      const matra = to.krama_matra_idx[krama_index];
      if (!join(to.krama_kinds[krama_index], matra, char, is_halant, is_nuqta, false))
        put_krama_item(krama_index);
    }
    return end;
  }

  // Step 1: the longest text of the map
  const trie = typing ? to.compact_typing_map : from.compact_map;
  let index = walk(trie, text, raw, end);
  if (match_end !== end) {
    // (a match past a vowel that is not one has no single krama or is ॐ, `0`: checked for every map
    // in `fast_paths.test.ts`)
    const retracted =
      trie.single_krama[index] <= 0 && to_brahmic && ends_with_vyanjana()
        ? retract_to_vowel(trie, text, end, raw)
        : -1;
    if (retracted !== -1) index = retracted;
    else if (match_end < text.length && isLatinCombiningMark(text.charCodeAt(match_end))) {
      // decomposed text: kaī is k a ī, not kai + U+0304
      const head = split_before_mark(lookup_data, trie, text, pos);
      if (head !== -1) {
        index = head;
        match_end = pos + trie.texts[head].length;
      }
    }
  }
  if (match_end === text.length) reached_end = true;
  if (
    om_only_at_word_start &&
    trie.single_krama[index] === OM_KRAMA_INDEX &&
    (pos === 0 ? starts_in_word : isWordCp(text.codePointAt(prev_index(text, pos))!))
  ) {
    index = split_om(lookup_data, trie, index);
    match_end = pos + trie.texts[index].length;
  }

  const next = match_end;
  const match_text = trie.texts[index];
  const has_next = (trie.flags[index] & COMPACT_FLAG_HAS_NEXT) !== 0;
  const custom = typing ? trie.custom_back_ref[index] : -1;
  if (custom >= 0 && custom < to.custom_script_chars_arr.length) {
    const [custom_text, , kind] = to.custom_script_chars_arr[custom];
    const is_nuqta = to.script_type === 'brahmic' && match_text === to.nuqta;
    const is_halant = to_brahmic && match_text === joiner;
    join(kind ?? LIST_KIND_NONE, -1, match_text, is_halant, is_nuqta, has_next);
    put_text(custom_text);
    return next;
  }

  const krama_kind = trie.krama_kind[index];
  const fallback = trie.fallback_krama_idx[index];
  if (krama_kind === KRAMA_KIND_HAS_OUTPUT) {
    const krama = trie.kramas[index]!;
    const first = krama[0];
    const last = krama[krama.length - 1];
    const fallback_kind = trie.fallback_kind[index];
    const kind = fallback_kind || (to.krama_kinds[first] ?? LIST_KIND_NONE);
    const matra = fallback_kind ? -1 : (to.krama_matra_idx[first] ?? -1);
    const is_halant = krama.length === 1 && (to.krama_flags[first] & KRAMA_FLAG_HALANT) !== 0;
    const keeps_context =
      to_tamil_ext &&
      last >= 0 &&
      isTaExtSuperscriptTailCp(to.krama_units[(last << 3) + to.krama_lengths[last] - 1]);
    const text_of_item = is_halant ? joiner : match_text;
    if (!join(kind, matra, text_of_item, is_halant, false, has_next, keeps_context)) {
      const start = at;
      for (let i = 0; i < krama.length; i++) put_krama(krama[i]);
      move_before_superscript(start, to.krama_kinds[last]);
    }
  } else if (krama_kind !== KRAMA_KIND_PREFIX_ONLY && fallback >= 0) {
    const matra = to.krama_matra_idx[fallback];
    if (!join(to.krama_kinds[fallback], matra, match_text, false, false, has_next && !to_brahmic))
      put_krama_item(fallback);
  } else {
    // Written as it is, it ends the context (in typing not a prefix of longer keys, while one can
    // follow)
    const is_prefix = krama_kind === KRAMA_KIND_PREFIX_ONLY;
    join(LIST_KIND_NONE, -1, match_text, false, false, has_next && is_prefix);
    if (!(typing && is_prefix)) clear_context();
    put_text(match_text);
  }
  return next;
}

/** To a brahmic script: the halant of a last vyanjana */
function finish_from_other() {
  if (to_brahmic && !include_inherent_vowel && (prev_state & KIND_MASK) === LIST_KIND_VYANJANA) {
    const start = at;
    put_text(joiner);
    move_before_superscript(start, LIST_KIND_MATRA);
  }
}

/** Plain Other -> Brahmic and Other -> Other (not to `Normal` with the preserve specific chars
 * option), one-shot */
export function transliterate_from_other_fast(
  text: string,
  from: ScriptData,
  to_data: ScriptData,
  use_native_numerals: boolean,
  include_inherent_vowel_: boolean,
  om_only_at_word_start_: boolean
): string {
  start_output(to_data);
  typing = false;
  include_inherent_vowel = include_inherent_vowel_;
  om_only_at_word_start = om_only_at_word_start_;
  starts_in_word = false;
  const { items, entries, entry_items } = usual_chars_of(from);
  const { t0_target: next_0, t1_target: next_1 } = from.compact_map;
  const slow_bits = use_native_numerals ? SLOW : SLOW | IS_ASCII_DIGIT;
  const { single_units, krama_units, krama_lengths, krama_kinds, krama_matra_idx } = to_data;
  // (locals: see `transliterate_from_brahmic_fast`)
  const halant = to_brahmic ? joiner.charCodeAt(0) : 0;
  const halant_low = to_brahmic && joiner.length > 1 ? joiner.charCodeAt(1) : 0;
  const is_tamil_ext = to_tamil_ext;
  // (with the inherent vowel option every step is the general one)
  const has_usual_loop = !(to_brahmic && include_inherent_vowel);
  const last = text.length - 1;
  make_room(text.length * 2 + ROOM);

  let pos = 0;
  while (pos <= last) {
    // The usual ASCII texts of one krama (`p`: local of the loop for `at`)
    if (has_usual_loop && !(is_tamil_ext && ends_with_superscript())) {
      const o = out;
      const limit = o.length - ROOM;
      let p = at;
      let c = text.charCodeAt(pos);
      let after_vyanjana = (prev_state & KIND_MASK) === LIST_KIND_VYANJANA;
      const start = pos;
      while (pos <= last && p <= limit && c < 0x80) {
        let item = items[c];
        let end = pos + 1;
        let next = pos < last ? text.charCodeAt(end) : 0xffff; // (no index, not a mark)
        // (NUL has no index here: `0` is "no next character" in an item)
        let index = next < 0x80 && next !== 0 ? next : NO_INDEX;
        if (index === (item & 0xff) || index === ((item >> NEXT_1_SHIFT) & 0xff)) {
          // follow the map to the longest text
          let entry = entries[c];
          do {
            entry = index === (item & 0xff) ? next_0[entry] : next_1[entry];
            item = entry_items[entry];
            next = end < last ? text.charCodeAt(end + 1) : 0xffff;
            end++;
            index = next < 0x80 && next !== 0 ? next : NO_INDEX;
          } while (index === (item & 0xff) || index === ((item >> NEXT_1_SHIFT) & 0xff));
          if (next >= 0x300 && next <= 0x36f) break; // `isLatinCombiningMark`
        }
        if ((item & (slow_bits | ((index << 18) & NEXT_NO_INDEX))) !== 0) break;
        if ((item & COPY) !== 0) {
          if (after_vyanjana) {
            o[p++] = halant;
            if (halant_low !== 0) o[p++] = halant_low;
            after_vyanjana = false;
          }
          o[p++] = c;
        } else {
          let krama_index = (item >> KRAMA_SHIFT) & 0xff;
          const kind = krama_kinds[krama_index];
          if (kind === LIST_KIND_MATRA) break;
          if (after_vyanjana) {
            if (kind === LIST_KIND_SVARA) {
              krama_index = krama_matra_idx[krama_index];
            } else {
              o[p++] = halant;
              if (halant_low !== 0) o[p++] = halant_low;
            }
          }
          after_vyanjana = kind === LIST_KIND_VYANJANA;
          if (krama_index >= 0) {
            const single = single_units[krama_index];
            if (single !== 0) {
              o[p++] = single;
            } else {
              const length = krama_lengths[krama_index];
              for (let i = 0; i < length; i++) o[p + i] = krama_units[(krama_index << 3) + i];
              p += length;
              if (is_tamil_ext && length > 1 && isTaExtSuperscriptTailCp(o[p - 1])) {
                pos = end;
                break;
              }
            }
          }
        }
        pos = end;
        c = next;
      }
      at = p;
      if (pos !== start) prev_state = after_vyanjana ? LIST_KIND_VYANJANA : LIST_KIND_NONE;
      if (pos > last) break;
      if (p > limit) {
        make_room(ROOM);
        continue;
      }
    }
    pos = step_from_other(text, pos, from, use_native_numerals);
  }
  finish_from_other();
  return out_text(0, at);
}

// ---------------------------------------------------------------------------------------------
// Typing
// ---------------------------------------------------------------------------------------------

/**
 * Where an incremental (typing) transliteration resumes: the state right before the last token of
 * the input, which the next key can still change. Everything before it is settled. A key gives
 * only the text from there, so it costs about the same whatever the length of the word is.
 *
 * `transliterate_typing_fast` starts from it and moves it to before the last token of its text.
 */
export type TypingCheckpoint = {
  /** position of the token in the text given, `0` if it did not move */
  in_pos: number;
  /** position of its output in the output of the call */
  out_pos: number;
  /** the context before it */
  state: number;
  length: number;
  /** the character before it is one of a word */
  in_word: boolean;
};

export const new_checkpoint = (): TypingCheckpoint => ({
  in_pos: 0,
  out_pos: 0,
  state: 0,
  length: 0,
  in_word: false
});

/**
 * Typing (`Normal`) into a script which is not `Normal`. The output is left in `out` (its first
 * units, as many as returned), the context length is `typing_context_length()`.
 *
 * A token is read only from the text from its start, so the next key changes only the last one:
 * - ॐ inside a word is split after the longest match, which can change when the next key extends
 *   it: the checkpoint is not moved past a match that got to the end of the text.
 * - Tamil-Extended: a mAtrA goes before a superscript that is already written, so the checkpoint
 *   is not moved to a token after a superscript.
 */
export function transliterate_typing_fast(
  text: string,
  checkpoint: TypingCheckpoint,
  from: ScriptData,
  to_data: ScriptData,
  use_native_numerals: boolean,
  include_inherent_vowel_: boolean,
  om_only_at_word_start_: boolean
): number {
  start_output(to_data);
  typing = true;
  include_inherent_vowel = include_inherent_vowel_;
  om_only_at_word_start = om_only_at_word_start_;
  starts_in_word = checkpoint.in_word;
  reached_end = false;
  prev_state = checkpoint.state;
  prev_len = checkpoint.length;
  checkpoint.in_pos = 0;
  checkpoint.out_pos = 0;
  if (to_data.typing_combined_char_table === null) ensureTypingLookups(to_data, from);
  make_room(ROOM);

  let pos = 0;
  while (pos < text.length) {
    if (pos > 0 && !reached_end && !(to_tamil_ext && ends_with_superscript())) {
      checkpoint.in_pos = pos;
      checkpoint.out_pos = at;
      checkpoint.state = prev_state;
      checkpoint.length = prev_len;
    }
    pos = step_from_other(text, pos, from, use_native_numerals);
  }
  if (om_only_at_word_start && checkpoint.in_pos > 0)
    checkpoint.in_word = isWordCp(text.codePointAt(prev_index(text, checkpoint.in_pos))!);
  finish_from_other();
  return at;
}

/** The context length after the last `transliterate_typing_fast`: `0` if it can be cleared */
export const typing_context_length = () => prev_len;
