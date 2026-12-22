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
  KRAMA_FLAG_HALANT,
  KRAMA_FLAG_NUQTA,
  LIST_KIND_ANYA,
  LIST_KIND_MATRA,
  LIST_KIND_NONE,
  LIST_KIND_SVARA,
  LIST_KIND_VYANJANA,
  typing_map_of,
  type ScriptData,
  type TextMap,
  type TypingMap
} from '../utils/get_script_data';
import { DIRECT_KRAMA_FLAG, SKIP_CHAR_TAG, prev_index } from '../utils/get_script_data/char_table';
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
  ends_with_vyanjana,
  ends_with_vyanjana_matra,
  find_krama,
  is_latin_combining_mark,
  is_om_only_at_word_start,
  is_superscript,
  is_vedic_svara,
  is_word_cp,
  krama_kind,
  krama_matra,
  push_item,
  KIND_MASK,
  MAX_PREV_ITEMS,
  OM_KRAMA_INDEX
} from './helpers';
import { ROOM, grow_out, out, out_text } from './output_buffer';
import { has_output, next_text, sign_has_base, split_before_mark, split_om } from './text_map';

/** where the next unit of the output goes */
let at = 0;
/** the target script, whose texts are written */
let to: ScriptData;
let to_brahmic = false;
/** Tamil-Extended: a mAtrA, halant or Vedic svara goes before the superscript just written */
let to_tamil_ext = false;
/** what joins the items: the halant (to a brahmic script), else the inherent vowel */
let joiner = '';
/** The last items read (`push_item`) and how many they are */
let prev_items = 0;
let prev_count = 0;
/** Typing: the keys of the target script */
let typing_map: TypingMap | null = null;
let include_inherent_vowel = false;

function start_output(to_data: ScriptData) {
  at = 0;
  to = to_data;
  to_brahmic = to_data.script_type === 'brahmic';
  to_tamil_ext = to_data.script_name === 'Tamil-Extended';
  joiner = to_data.halant || to_data.schwa_character;
  clear_context();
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

const ends_with_superscript = () => at > 0 && is_superscript(out[at - 1]);

/**
 * To Tamil-Extended, after an item was written from `start` on: if a superscript is before it, a
 * mAtrA / halant or a Vedic svara goes before the superscript, and of a mAtrA which starts with
 * the halant (்ரு²) only that.
 */
function move_before_superscript(start: number, kind: number) {
  if (!to_tamil_ext || start === 0 || at === start) return;
  const superscript = out[start - 1];
  if (!is_superscript(superscript)) return;
  const starts_with_halant = out[start] === joiner.charCodeAt(0);
  if (starts_with_halant && (kind === LIST_KIND_MATRA || at === start + 1)) {
    out[start - 1] = out[start];
    out[start] = superscript;
  } else if (kind === LIST_KIND_MATRA || is_vedic_svara(out[at - 1])) {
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

function clear_context() {
  prev_items = 0;
  prev_count = 0;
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
  if (kind === LIST_KIND_ANYA && ends_with_vyanjana_matra(prev_items)) clear_context();
  let written = false;
  if (to_brahmic) {
    const after_vyanjana = (prev_items & KIND_MASK) === LIST_KIND_VYANJANA;
    const start = at;
    if (after_vyanjana && (kind === LIST_KIND_MATRA || kind === LIST_KIND_SVARA)) {
      if (kind === LIST_KIND_SVARA) put_krama(matra);
      else put_text(text);
      written = true;
    } else if (
      include_inherent_vowel
        ? kind === LIST_KIND_VYANJANA && ends_with_vyanjana(prev_items)
        : after_vyanjana && kind !== LIST_KIND_MATRA && !is_halant
    ) {
      put_text(joiner);
    }
    move_before_superscript(start, LIST_KIND_MATRA);
  }
  if (
    typing_map !== null &&
    !has_next &&
    kind !== LIST_KIND_VYANJANA &&
    !(to_tamil_ext && (keeps_context || ends_with_superscript()))
  ) {
    clear_context();
  } else {
    prev_items = push_item(prev_items, kind, is_nuqta);
    if (prev_count < MAX_PREV_ITEMS) prev_count++;
  }
  return written;
}

/** the end of the last match: `match_text` sets it and returns the entry */
let match_end = 0;

/** Follows the map from its text `index` (read up to `pos`) to the longest text */
function walk(map: TextMap, text: string, index: number, pos: number): number {
  while (pos < text.length && map.next_cps[index] !== null) {
    const cp = text.codePointAt(pos)!;
    const next = next_text(map, index, cp);
    if (next === -1) break;
    index = next;
    pos += cp > 0xffff ? 2 : 1;
  }
  match_end = pos;
  return index;
}

// ---------------------------------------------------------------------------------------------
// From a brahmic script
// ---------------------------------------------------------------------------------------------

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
  const raw = from.map.chars.get(cp);
  let krama_index = -1;
  let kind = LIST_KIND_NONE;
  let next = end;

  if (raw >= SKIP_CHAR_TAG || (!use_native_numerals && cp >= 0x30 && cp <= 0x39)) {
    // copied
  } else if (raw >= DIRECT_KRAMA_FLAG) {
    krama_index = raw & 0x7fff;
  } else {
    const { map } = from;
    const index = walk(map, text, raw, end);
    if (index === from.dead_consonant_sign_index && !sign_has_base(from, text, pos)) {
      // Tamil ம் without a syllable to go with: only the consonant is read here
      krama_index = find_krama(from, text.substring(pos, end));
    } else {
      next = match_end;
      kind = map.fallback_kind[index];
      krama_index =
        map.single_krama[index] >= 0 ? map.single_krama[index] : map.fallback_krama_idx[index];
      const krama = map.kramas[index];
      if (krama_index < 0 && krama !== null) {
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
            if (is_tamil_ext && is_superscript(o[p - 1])) break;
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
function retract_to_vowel(map: TextMap, text: string, pos: number, index: number): number {
  const end = match_end;
  let vowel = -1;
  let vowel_end = 0;
  while (true) {
    const kind = krama_kind(to, map.single_krama[index]);
    if (kind === LIST_KIND_SVARA || kind === LIST_KIND_MATRA) {
      vowel = index;
      vowel_end = pos;
    } else if (vowel !== -1 && map.kramas[index] !== null) {
      match_end = vowel_end;
      return vowel;
    }
    if (pos >= end) return -1;
    const cp = text.codePointAt(pos)!;
    index = next_text(map, index, cp);
    pos += cp > 0xffff ? 2 : 1;
  }
}

/** Whether the text starts inside a word (typing: the text before it is not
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
  const map = typing_map ?? from.map;
  const cp = text.codePointAt(pos)!;
  const end = pos + (cp > 0xffff ? 2 : 1);
  if (!use_native_numerals && cp >= 0x30 && cp <= 0x39) {
    join(LIST_KIND_NONE, -1, '', false, false, false);
    put_text(text[pos]);
    return end;
  }
  const raw = map.chars.get(cp);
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
      const is_nuqta = char === to.nuqta;
      const matra = to.krama_matra_idx[krama_index];
      if (!join(to.krama_kinds[krama_index], matra, char, is_halant, is_nuqta, false))
        put_krama_item(krama_index);
    }
    return end;
  }

  // Step 1: the longest text of the map
  let index = walk(map, text, raw, end);
  if (match_end !== end) {
    // (a match past a vowel that is not one has no single krama or is ॐ, `0`: checked for every map
    // in `fast_paths.test.ts`)
    const retracted =
      map.single_krama[index] <= 0 && to_brahmic && ends_with_vyanjana(prev_items)
        ? retract_to_vowel(map, text, end, raw)
        : -1;
    if (retracted !== -1) index = retracted;
    else if (match_end < text.length && is_latin_combining_mark(text.charCodeAt(match_end))) {
      // decomposed text: kaī is k a ī, not kai + U+0304
      const head = split_before_mark(map, text, pos, match_end);
      if (head !== -1) {
        index = head;
        match_end = pos + map.texts[head].length;
      }
    }
  }
  if (match_end === text.length) reached_end = true;
  if (
    om_only_at_word_start &&
    map.single_krama[index] === OM_KRAMA_INDEX &&
    (pos === 0 ? starts_in_word : is_word_cp(text.codePointAt(prev_index(text, pos))!))
  ) {
    index = split_om(map, index);
    match_end = pos + map.texts[index].length;
  }

  const next = match_end;
  const match_text = map.texts[index];
  const has_next = map.next_cps[index] !== null;
  if (typing_map !== null && typing_map.custom_back_ref[index] >= 0) {
    // (a key is never the text of the halant or nuqta)
    const [custom_text, , kind] = typing_map.custom_chars[typing_map.custom_back_ref[index]];
    join(kind, -1, match_text, false, false, has_next);
    put_text(custom_text);
    return next;
  }

  const krama = map.kramas[index];
  const fallback = map.fallback_krama_idx[index];
  if (has_output(krama)) {
    const first = krama[0];
    const last = krama[krama.length - 1];
    const fallback_kind = map.fallback_kind[index];
    const kind = fallback_kind || krama_kind(to, first);
    const matra = fallback_kind ? -1 : krama_matra(to, first);
    const is_halant = krama.length === 1 && (to.krama_flags[first] & KRAMA_FLAG_HALANT) !== 0;
    const keeps_context =
      to_tamil_ext &&
      last >= 0 &&
      is_superscript(to.krama_units[(last << 3) + to.krama_lengths[last] - 1]);
    const text_of_item = is_halant ? joiner : match_text;
    if (!join(kind, matra, text_of_item, is_halant, false, has_next, keeps_context)) {
      const start = at;
      for (let i = 0; i < krama.length; i++) put_krama(krama[i]);
      move_before_superscript(start, to.krama_kinds[last]);
    }
  } else if (fallback >= 0) {
    const matra = to.krama_matra_idx[fallback];
    if (!join(to.krama_kinds[fallback], matra, match_text, false, false, has_next && !to_brahmic))
      put_krama_item(fallback);
  } else {
    // Written as it is, it ends the context (in typing not a prefix of longer keys, while one can
    // follow)
    const is_prefix = krama !== null;
    join(LIST_KIND_NONE, -1, match_text, false, false, has_next && is_prefix);
    if (typing_map === null || !is_prefix) clear_context();
    put_text(match_text);
  }
  return next;
}

/** To a brahmic script: the halant of a last vyanjana */
function finish_from_other() {
  if (to_brahmic && !include_inherent_vowel && (prev_items & KIND_MASK) === LIST_KIND_VYANJANA) {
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
  include_inherent_vowel_: boolean
): string {
  start_output(to_data);
  typing_map = null;
  include_inherent_vowel = include_inherent_vowel_;
  om_only_at_word_start = is_om_only_at_word_start(from, to_data);
  starts_in_word = false;
  const { items, entries, entry_items, next_0, next_1 } = usual_chars_of(from);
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
      let after_vyanjana = (prev_items & KIND_MASK) === LIST_KIND_VYANJANA;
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
          if (next >= 0x300 && next <= 0x36f) break; // `is_latin_combining_mark`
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
              if (is_tamil_ext && length > 1 && is_superscript(o[p - 1])) {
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
      if (pos !== start) prev_items = after_vyanjana ? LIST_KIND_VYANJANA : LIST_KIND_NONE;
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
  prev_items: number;
  prev_count: number;
  /** the character before it is one of a word */
  in_word: boolean;
};

export const new_checkpoint = (): TypingCheckpoint => ({
  in_pos: 0,
  out_pos: 0,
  prev_items: 0,
  prev_count: 0,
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
  include_inherent_vowel_: boolean
): number {
  start_output(to_data);
  typing_map = typing_map_of(to_data);
  include_inherent_vowel = include_inherent_vowel_;
  om_only_at_word_start = is_om_only_at_word_start(from, to_data);
  starts_in_word = checkpoint.in_word;
  reached_end = false;
  prev_items = checkpoint.prev_items;
  prev_count = checkpoint.prev_count;
  checkpoint.in_pos = 0;
  checkpoint.out_pos = 0;
  make_room(ROOM);

  let pos = 0;
  while (pos < text.length) {
    if (pos > 0 && !reached_end && !(to_tamil_ext && ends_with_superscript())) {
      checkpoint.in_pos = pos;
      checkpoint.out_pos = at;
      checkpoint.prev_items = prev_items;
      checkpoint.prev_count = prev_count;
    }
    pos = step_from_other(text, pos, from, use_native_numerals);
  }
  if (om_only_at_word_start && checkpoint.in_pos > 0)
    checkpoint.in_word = is_word_cp(text.codePointAt(prev_index(text, checkpoint.in_pos))!);
  finish_from_other();
  return at;
}

/** The context length after the last `transliterate_typing_fast`: `0` if it can be cleared */
export const typing_context_length = () => prev_count;
