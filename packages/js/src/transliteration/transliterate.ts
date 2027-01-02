/**
 * The transliteration core.
 *
 * The input is read once, from the start to the end, by two functions:
 *
 * - `step` reads the text at a position, whatever it is:
 *   1. A character that is copied as it is (space, punctuation, an ASCII digit when native
 *      numerals are off) or a preserved custom character.
 *   2. Step 1 (`matcher.ts`): the longest text of the text to krama map at this position.
 *   3. Step 2: a character without a match (or a match without a krama of its own) is the krama
 *      with the same text. An unknown character is copied.
 *   Before an item is written `join` (`context.ts`) looks at the last ones: between a brahmic and an
 *   `other` script the inherent vowel, the halant and the mAtrA form of a vowel depend on what came
 *   before. After it the custom rules of the enabled options are applied (`custom_rules.ts`).
 * - `transliterate_usual` is a loop for the usual characters, the ones that are read on their own (or
 *   as an ASCII text) and written as one krama. What to do with one is a number of the action table
 *   of the script (`usual_chars.ts`), and one check tells if the next character could make a longer
 *   text with it. Everything else is left to `step`: the loop only makes the usual case fast.
 *
 * Tamil-Extended has its own handling in Step 1 (`tamil_ext.ts`) and when writing (`context.ts`).
 */
import {
  KRAMA_HALANT_IDX,
  LIST_KIND_MATRA,
  LIST_KIND_NONE,
  LIST_KIND_VYANJANA,
  LONG_TEXT,
  getScriptData
} from '../utils/get_script_data';
import { DIRECT_KRAMA_FLAG, SKIP_CHAR_TAG } from '../utils/get_script_data/char_table';
import {
  COPY,
  IS_ASCII_DIGIT,
  IS_VOWEL_KEY,
  IS_VYANJANA,
  KRAMA_SHIFT,
  NEXT_1_SHIFT,
  NEXT_NO_INDEX,
  NO_INDEX,
  SLOW,
  TAKES_JOINER,
  index_of,
  usual_chars_of
} from '../utils/get_script_data/usual_chars';
import type { script_list_type } from '../utils/lang_list';
import { set_options, type CustomOptionType } from './options';
import { apply_custom_rules } from './custom_rules';
import {
  clear_context,
  create_ctx,
  is_after_superscript,
  join,
  move_before_superscript,
  MODE_BRAHMIC_TO_OTHER,
  MODE_NONE,
  MODE_OTHER_TO_BRAHMIC,
  type Ctx
} from './context';
import { has_output, match_text_to_krama, only_read_in_longer_text } from './matcher';
import { ROOM, make_room, output, output_text, put_text } from './output_buffer';
import {
  cp_width,
  ends_with_vyanjana,
  find_krama,
  is_latin_combining_mark,
  is_superscript,
  krama_text,
  next_text,
  KIND_MASK,
  ZWJ,
  ZWNJ
} from './helpers';

export { get_active_custom_options, type CustomOptionList, type CustomOptionType } from './options';

/** Starts reading `text` with `ctx`, and the output */
function start(ctx: Ctx, text: string) {
  ctx.text = text;
  ctx.pos = 0;
  output.at = 0;
  output.pieces = ctx.custom_rules === null ? null : [];
  make_room(text.length * 2 + ROOM);
}

/** `ONE_KRAMA[i]` is `[i]` */
const ONE_KRAMA = Array.from({ length: 0x80 }, (_, i) => [i]);
const NO_KRAMA: readonly number[] = [];

/** A text that is copied. It also ends the context, unless `keeps_context` */
function copy(ctx: Ctx, text: string, has_next: boolean, keeps_context: boolean) {
  // (first what the context still needs, a pending halant goes before the text: k0 -> क्0)
  join(ctx, text, LIST_KIND_NONE, text === ctx.brahmic.halant, -1, has_next);
  if (!keeps_context) clear_context(ctx);
  put_text(text);
}

/** Reads the text at `ctx.pos`: one character or the longest text of the map there */
function step(ctx: Ctx) {
  const { text, pos, from, to, map, typing_map, mode } = ctx;
  const cp = text.codePointAt(pos)!;
  ctx.pos = pos + cp_width(cp);
  if (ctx.skipped_superscript !== -1 && pos >= ctx.skipped_superscript) {
    // a Tamil-Extended superscript that was read with a match before it (and is not inside another)
    const is_here = pos === ctx.skipped_superscript;
    ctx.skipped_superscript = -1;
    if (is_here) return;
  }
  const first_index = map.chars.get(cp);
  ctx.last_entry = -1;
  if (first_index === SKIP_CHAR_TAG) return copy(ctx, text[pos], false, false);
  if (!ctx.use_native_numerals && cp >= 0x30 && cp <= 0x39)
    return copy(ctx, text[pos], false, true);
  if (ctx.preserved_chars_map !== null) {
    // (unless it starts a longer text, the Sinhala ZWJ + al-lakuna `‍්` is a halant)
    const { custom_chars, texts } = ctx.preserved_chars_map;
    const char = String.fromCodePoint(cp);
    const custom_char = custom_chars.filter((item) => item[0] === char).pop();
    if (custom_char !== undefined && !only_read_in_longer_text(from, text, pos)) {
      join(ctx, char, custom_char[2]);
      return put_text(texts[custom_char[1] ?? -1] ?? '');
    }
  }

  // Step 1: Search for the character in the text to krama map
  const index = first_index < DIRECT_KRAMA_FLAG ? match_text_to_krama(ctx, first_index, pos) : -1;
  ctx.last_entry = index;
  const item_text = index === -1 ? text.substring(pos, ctx.pos) : map.texts[index];
  let has_next = index !== -1 && map.next_cps[index] !== null;
  if (typing_map !== null && index !== -1 && typing_map.custom_back_ref[index] >= 0) {
    // A key of the typing map that is a custom script character of the target script
    const [custom_text, , kind] = typing_map.custom_chars[typing_map.custom_back_ref[index]];
    join(ctx, item_text, kind, false, -1, has_next);
    return put_text(custom_text);
  }
  const has_krama = index !== -1 && map.has_krama[index];
  let krama: readonly number[];
  if (index !== -1) krama = map.kramas[index];
  else {
    // Step 2: Search for it in the krama texts
    const krama_index =
      first_index >= DIRECT_KRAMA_FLAG ? first_index & 0x7fff : find_krama(from, item_text);
    krama = ONE_KRAMA[krama_index] ?? NO_KRAMA; // (`-1` and `0x7fff`: none)
  }

  if (!has_output(krama)) {
    // Not read as any krama: written as it is. A ZWJ / ZWNJ only changes how a Brahmic text is
    // shown (a conjunct, half form or the eyelash ra र‍्), it is not written in Normal / Romanized
    // and does not end the syllable: क्‍ष and क‍्ष are kSha (were k‍Sha and ka‍Sha)
    if (!has_krama && mode === MODE_BRAHMIC_TO_OTHER && (item_text === ZWJ || item_text === ZWNJ))
      return;
    // (the start of longer keys keeps the context in typing, like `c` of `ch`)
    return copy(ctx, item_text, has_krama && has_next, has_krama && ctx.typing_mode);
  }

  const first = krama[0];
  const last = krama[krama.length - 1];
  const kind = index === -1 ? ctx.brahmic.krama_kinds[first] : map.kinds[index];
  // (a Tamil-Extended mAtrA can start with the halant: ்ரு²)
  const is_halant =
    (first === KRAMA_HALANT_IDX && krama.length === 1) ||
    (from.is_tamil_ext && item_text.startsWith(from.halant));
  // To a brahmic script only the start of longer keys with a krama of its own keeps the context
  if (mode === MODE_OTHER_TO_BRAHMIC) has_next &&= has_krama;
  // (only typing uses it)
  const ends_with_superscript =
    ctx.typing_mode &&
    to.is_tamil_ext &&
    is_superscript(krama_text(to, last).slice(-1).charCodeAt(0));
  const matra = to.krama_matra_idx[first];
  if (!join(ctx, item_text, kind, is_halant, matra, has_next, ends_with_superscript)) {
    const item_start = output.at;
    for (let i = 0; i < krama.length; i++) {
      put_text(krama_text(to, krama[i]));
      // The rules see every piece of a match, not only the last: Romanized sh (स्ह) -> ස්‍හ with
      // the Sinhala conjunct ZWJ, Sinhala ඟ (ङ्ग) -> nga, or -> ंग with the anusvAra option
      if (ctx.custom_rules !== null && i < krama.length - 1)
        apply_custom_rules(ctx, pos, krama.slice(0, i + 1), krama[i + 1]);
    }
    move_before_superscript(to, item_start, to.krama_kinds[last]);
  }
  if (ctx.custom_rules !== null) apply_custom_rules(ctx, pos, krama);
}

/** Whether the last item is a vyanjana without its vowel */
const needs_joiner = ({ mode, prev_items }: Ctx): boolean =>
  mode === MODE_BRAHMIC_TO_OTHER
    ? ends_with_vyanjana(prev_items)
    : mode === MODE_OTHER_TO_BRAHMIC && (prev_items & KIND_MASK) === LIST_KIND_VYANJANA;

/**
 * Reads all of the text, handling the ~95% usual characters in a tight inner loop and yielding to
 * `step(ctx)` whenever an unusual character or edge case is reached.
 *
 * Key V8 / JIT invariants kept deliberately here:
 * - `units` is a loop-invariant `const` TypedArray, so `make_room` is only called *outside* the
 *   inner `while` (otherwise V8 reloads `output.units` from memory on every iteration).
 * - The usual way through the inner `while` calls no function of the module, and the numbers from
 *   outside of it are made with `| 0`: V8 would check on every iteration that they are still the
 *   same function / integers.
 * - `char_code_at = ''.charCodeAt` avoids megamorphic `text.charCodeAt` deopts when callers pass
 *   more than 4 internal V8 string representations (flat, sliced, cons, 1-byte, 2-byte).
 * - Only `after_vyanjana` is tracked inside the inner loop (richer states like `nuqta` have `SLOW`
 *   set in `UsualChars` and always go through `step`).
 */
function transliterate_usual(ctx: Ctx) {
  const { text, from, to, mode, joiner } = ctx;
  const { items, targets, block_id } = usual_chars_of(from);
  const { krama_pairs, krama_matra_idx, is_tamil_ext } = to;
  const slow_bits = (ctx.use_native_numerals ? SLOW : SLOW | IS_ASCII_DIGIT) | 0;
  // (without a context no item is one that waits for its joiner)
  const vyanjana_bit = (mode === MODE_NONE ? 0 : IS_VYANJANA) | 0;
  // (a halant outside the BMP is two units)
  const joiner_0 = joiner.charCodeAt(0) | 0;
  const joiner_1 = joiner.charCodeAt(1) | 0;
  const last = text.length - 1;
  const char_code_at = ''.charCodeAt;

  while (ctx.pos <= last) {
    if (!is_after_superscript(to)) {
      const { units } = output;
      const limit = units.length - ROOM;
      let { at } = output;
      let { pos } = ctx;
      let end = pos;
      let after_vyanjana = needs_joiner(ctx) ? vyanjana_bit : 0;
      /** of the text `pos..end`: a character, or the entry of the map that it is */
      let state = index_of(char_code_at.call(text, pos), block_id);
      let item = items[state];
      // V8 checks the type of an array and loads its address and length on every use in a loop, but
      // not if it was used before the loop. (What is written here is not part of the output.)
      units[at] = krama_pairs[0] + krama_matra_idx[0] + targets[0];
      // (at the end of the text it is the one of `NO_INDEX`, which is `SLOW`)
      while (at <= limit) {
        end++;
        const next = end <= last ? char_code_at.call(text, end) : 0xffff;
        let next_index = NO_INDEX;
        if (next < 0x80) next_index = next;
        else if (next >> 7 === block_id) next_index = (next & 0x7f) | 0x80;
        // (a combining mark can split the text before it, see `split_before_mark`)
        else if (next >= 0x300 && next <= 0x36f) break;
        if (next_index === (item & 0xff) || next_index === ((item >> NEXT_1_SHIFT) & 0xff)) {
          // follow the map to the longest text
          if (next === 0) break; // (`0` is "no next character" in an item)
          state = targets[(state << 1) | (next_index === (item & 0xff) ? 0 : 1)];
          item = items[state];
          continue;
        }
        // Single-mask bailout: catches `SLOW`, `IS_ASCII_DIGIT`, and `NEXT_NO_INDEX` when
        // `next_index === NO_INDEX (256)` (`256 << 18 === NEXT_NO_INDEX`).
        if ((item & (slow_bits | ((next_index << 18) & NEXT_NO_INDEX))) !== 0) break;
        let krama_index = (item >> KRAMA_SHIFT) & 0xff;
        if (after_vyanjana !== 0 && (item & IS_VOWEL_KEY) !== 0)
          krama_index = krama_matra_idx[krama_index];
        const written = (item & COPY) !== 0 ? state : krama_pairs[krama_index];
        if (written === LONG_TEXT) break;
        if (after_vyanjana !== 0 && (item & TAKES_JOINER) !== 0) {
          units[at++] = joiner_0;
          if (joiner_1 !== 0) units[at++] = joiner_1;
        }
        after_vyanjana = item & vyanjana_bit;
        pos = end;
        if (written !== 0) units[at++] = written; // (the low half of it)
        const second_unit = written >>> 16;
        if (second_unit !== 0) {
          units[at++] = second_unit;
          // A Tamil-Extended superscript was just emitted: break after advancing `pos` so the
          // next char goes to `step` + `move_before_superscript` if it is a mAtrA/halant/svara.
          if (is_tamil_ext && is_superscript(second_unit)) break;
        }
        state = next_index;
        item = items[state];
      }
      // Only overwrite `ctx.prev_items` if the inner loop actually consumed characters (otherwise
      // preserve whatever richer history, like `vyanjana + nuqta`, `step` left).
      if (pos !== ctx.pos)
        ctx.prev_items = after_vyanjana !== 0 ? LIST_KIND_VYANJANA : LIST_KIND_NONE;
      output.at = at;
      ctx.pos = pos;
      // If we exited only because the buffer filled (`at > limit`), grow it and re-enter the fast
      // loop directly instead of falling through to `step(ctx)`.
      if (at > limit) make_room(ROOM);
      if (pos > last || at > limit) continue;
    }
    step(ctx);
  }
}

/** The inherent vowel / halant that a last vyanjana still needs */
function finish(ctx: Ctx) {
  if (!needs_joiner(ctx) || (ctx.mode === MODE_OTHER_TO_BRAHMIC && ctx.include_inherent_vowel))
    return;
  const start = output.at;
  put_text(ctx.joiner);
  move_before_superscript(ctx.to, start, LIST_KIND_MATRA);
}

/** Transliterates `text` with what is set in `ctx` */
export function transliterate_with(ctx: Ctx, text: string): string {
  start(ctx, text);
  if (
    ctx.custom_rules === null &&
    ctx.preserved_chars_map === null &&
    ctx.typing_map === null &&
    !ctx.from.is_tamil_ext &&
    !(ctx.mode === MODE_OTHER_TO_BRAHMIC && ctx.include_inherent_vowel)
  )
    transliterate_usual(ctx);
  else while (ctx.pos < text.length) step(ctx);
  finish(ctx);
  return output_text();
}

/** Transliterates `text`, getting the script data of both scripts (built on first use) */
export function transliterate_text(
  text: string,
  from_script_name: script_list_type,
  to_script_name: script_list_type,
  transliteration_input_options?: CustomOptionType
): string {
  const ctx = create_ctx(getScriptData(from_script_name), getScriptData(to_script_name));
  if (transliteration_input_options) set_options(ctx, transliteration_input_options);
  return transliterate_with(ctx, text);
}

/** Where typing can resume: a place between two tokens of the text that was given */
export type Checkpoint = {
  /** position in the text */
  in_pos: number;
  /** length of the output for the text before it, which is settled */
  out_pos: number;
  /** the context there */
  prev_items: number;
  prev_count: number;
};

/**
 * The two places where the next key can resume in O(1) per keystroke.
 *
 * Example (typing into Devanagari):
 * - After `k` -> `क्`: `before_last` is before `k`, `end` is after `k`, `last_entry = entry("k")`.
 * - Next key `h`: `next_text(map, last_entry, 'h')` exists (`kh`) -> resume at `before_last` so
 *   `kh` is re-read as one token (`ख्`).
 * - Next key `a`: no continuation from `k` -> resume at `end` so `k` stays settled and only `a`
 *   is read with `prev = Vyanjana` (turning `क्` into `क`).
 */
export type Checkpoints = {
  /** before the last token */
  before_last: Checkpoint;
  /** after it */
  end: Checkpoint;
  /** Every key can change the last token, `end` is not one to resume at */
  is_open: boolean;
  /** The entry of the map of the last token, `-1` for a character without one */
  last_entry: number;
};

const new_checkpoint = (): Checkpoint => ({ in_pos: 0, out_pos: 0, prev_items: 0, prev_count: 0 });

export const new_checkpoints = (): Checkpoints => ({
  before_last: new_checkpoint(),
  end: new_checkpoint(),
  is_open: false,
  last_entry: -1
});

/** Sets the checkpoints to the start of a text */
export function reset_checkpoints(checkpoints: Checkpoints) {
  const { before_last, end } = checkpoints;
  before_last.in_pos = before_last.out_pos = before_last.prev_items = before_last.prev_count = 0;
  end.in_pos = end.out_pos = end.prev_items = end.prev_count = 0;
  checkpoints.is_open = false;
  checkpoints.last_entry = -1;
}

/** The one for the key `cp`. The last token is only read again if the key continues it, or is a
 * combining mark (which can split it, see `split_before_mark`). */
export function checkpoint_for({ map }: Ctx, checkpoints: Checkpoints, cp: number): Checkpoint {
  const { last_entry, is_open } = checkpoints;
  const is_changed = is_open || is_latin_combining_mark(cp);
  return is_changed || (last_entry !== -1 && next_text(map, last_entry, cp) !== -1)
    ? checkpoints.before_last
    : checkpoints.end;
}

/**
 * Sets `checkpoint` to `ctx.pos`, if the next keys can not change what was read before. (A token is
 * read only from the text from its start, so they change only the last one.) That is not so:
 * - after ॐ inside a word at the end of the text: it is split after the longest match, which can
 *   change when the next key extends it
 * - to Tamil-Extended after a superscript: a mAtrA goes before one that is already written
 *
 * @returns whether it was set
 */
function set_checkpoint(checkpoint: Checkpoint, ctx: Ctx): boolean {
  if (ctx.is_om_split_at_end || is_after_superscript(ctx.to)) return false;
  checkpoint.in_pos = ctx.pos;
  checkpoint.out_pos = output.at;
  checkpoint.prev_items = ctx.prev_items;
  checkpoint.prev_count = ctx.prev_count;
  return true;
}

/**
 * Typing (`Normal`) into a script: `text` goes on after the checkpoint `from`. The result is left in
 * `output`, and the `checkpoints` are the ones of `text`.
 *
 * @returns the length of the context, `0` if it can be cleared
 */
export function transliterate_typing(
  ctx: Ctx,
  text: string,
  from: Checkpoint,
  checkpoints: Checkpoints
): number {
  const { before_last, end } = checkpoints;
  start(ctx, text);
  ctx.is_om_split_at_end = false;
  ctx.prev_items = from.prev_items;
  ctx.prev_count = from.prev_count;
  while (ctx.pos < text.length) {
    set_checkpoint(before_last, ctx);
    step(ctx);
  }
  checkpoints.is_open = !set_checkpoint(end, ctx);
  checkpoints.last_entry = ctx.last_entry;
  finish(ctx);
  return ctx.prev_count;
}
