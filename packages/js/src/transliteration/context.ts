import {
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
import type { CustomRulesType } from './options';
import {
  ends_with_vyanjana,
  ends_with_vyanjana_matra,
  is_superscript,
  is_vedic_svara,
  push_item,
  KIND_MASK,
  MAX_PREV_ITEMS
} from './helpers';
import { ROOM, make_room, output, put_text } from './output_buffer';

// How the items read before (`prev_items`) are used, from the types of the two scripts
/** brahmic -> brahmic, or other -> other without typing: not at all */
export const MODE_NONE = 0;
/** the inherent vowel (schwa) is written after a vyanjana */
export const MODE_BRAHMIC_TO_OTHER = 1;
/** a vowel after a vyanjana is its mAtrA, a vyanjana without a vowel takes the halant */
export const MODE_OTHER_TO_BRAHMIC = 2;
/** typing (`Normal`) into an `other` script: only the length of the context is used */
export const MODE_TYPING_TO_OTHER = 3;

/** Everything a transliteration works with: the data, the options resolved once, and the state of
 * the pass over the input */
export type Ctx = {
  from: ScriptData;
  to: ScriptData;
  /** The brahmic script of the two (`to` if there is none), whose krama kinds are used */
  brahmic: ScriptData;
  mode: number;
  /** The typing map of the target script when its keys are read: in typing mode, or with the
   * `normal_to_all:use_typing_chars` option */
  typing_map: TypingMap | null;
  /** The map that is read: `typing_map`, else the one of the source script */
  map: TextMap;
  /** What joins the items: the halant (to a brahmic script), else the inherent vowel */
  joiner: string;
  typing_mode: boolean;
  use_native_numerals: boolean;
  include_inherent_vowel: boolean;
  /** The rules of the enabled custom options, `null` if there are none */
  custom_rules: CustomRulesType | null;
  /** the `all_to_normal:preserve_specific_chars` option: the typing map of the source script, whose
   * keys are written for its custom characters */
  preserved_chars_map: TypingMap | null;

  /** the input */
  text: string;
  /** UTF-16 index in `text` of the next character to read */
  pos: number;
  /** The last items read, see `push_item`. The kinds are the ones of the brahmic script of the
   * pair (in both directions), the texts were the ones of the input. */
  prev_items: number;
  /** How many of them there are. Typing: if this is 0, the external context can be cleared */
  prev_count: number;
  /** The entry of the map that was read last, `-1` for a character without one */
  last_entry: number;
  /** Typing: the text starts inside a word (what was before it is not in the input any more) */
  starts_in_word: boolean;
  /** Typing: ॐ at the end of the text was split (`split_om`) */
  is_om_split_at_end: boolean;
  /** From Tamil-Extended: index of the superscript that was read with the match before it (the
   * halant, mAtrA or Vedic svaras in between are read next), it is skipped. `-1` if none */
  skipped_superscript: number;
};

/** A context without custom options */
export function create_ctx(from: ScriptData, to: ScriptData, typing_mode: boolean = false): Ctx {
  let mode = typing_mode ? MODE_TYPING_TO_OTHER : MODE_NONE;
  if (from.script_type !== to.script_type)
    mode = from.script_type === 'brahmic' ? MODE_BRAHMIC_TO_OTHER : MODE_OTHER_TO_BRAHMIC;
  const ctx: Ctx = {
    from,
    to,
    brahmic: mode === MODE_BRAHMIC_TO_OTHER ? from : to,
    mode,
    typing_map: null,
    map: from.map,
    joiner: to.halant || to.schwa_character,
    typing_mode,
    use_native_numerals: true,
    include_inherent_vowel: false,
    custom_rules: null,
    preserved_chars_map: null,
    text: '',
    pos: 0,
    prev_items: 0,
    prev_count: 0,
    last_entry: -1,
    starts_in_word: false,
    is_om_split_at_end: false,
    skipped_superscript: -1
  };
  if (typing_mode) read_typing_chars(ctx);
  return ctx;
}

/** The keys of the target script are read */
export function read_typing_chars(ctx: Ctx) {
  ctx.typing_map = ctx.map = typing_map_of(ctx.to);
}

export function clear_context(ctx: Ctx) {
  ctx.prev_items = 0;
  ctx.prev_count = 0;
}

/** The text of the krama `index`, nothing if there is none (`-1`) */
export function put_krama({ krama_units, krama_lengths }: ScriptData, index: number) {
  if (index < 0) return;
  const length = krama_lengths[index];
  if (output.pieces !== null && length > 0) output.pieces.push(output.at);
  make_room(2 * ROOM);
  const { units, at } = output;
  for (let i = 0; i < length; i++) units[at + i] = krama_units[(index << 3) + i];
  output.at = at + length;
}

/** The output ends with a Tamil-Extended superscript: a mAtrA, halant or Vedic svara written next
 * goes before it */
export const is_after_superscript = (to: ScriptData): boolean =>
  to.is_tamil_ext && output.at > 0 && is_superscript(output.units[output.at - 1]);

/**
 * To Tamil-Extended, after an item was written from `start` on: if a superscript is before it, a
 * mAtrA / halant or a Vedic svara goes before the superscript, and of a mAtrA which starts with
 * the halant (்ரு²) only that.
 */
export function move_before_superscript(to: ScriptData, start: number, kind: number) {
  const { units, at } = output;
  if (!to.is_tamil_ext || start === 0 || at === start) return;
  const superscript = units[start - 1];
  if (!is_superscript(superscript)) return;
  const starts_with_halant = units[start] === to.halant.charCodeAt(0);
  if (starts_with_halant && (kind === LIST_KIND_MATRA || at === start + 1)) {
    units[start - 1] = units[start];
    units[start] = superscript;
  } else if (kind === LIST_KIND_MATRA || is_vedic_svara(units[at - 1])) {
    units.copyWithin(start - 1, start, at);
    units[at - 1] = superscript;
  }
}

/**
 * Called before an item is written: writes what the vyanjana before it still needs (the inherent
 * vowel, the halant, or the item itself as its mAtrA), then adds the item to the context.
 *
 * @param text the text read
 * @param kind its `LIST_KIND_*` in the brahmic script of the pair
 * @param matra for a svara: the krama of its mAtrA, `-1` if none
 * @param has_next typing: longer keys start with this one, the context is kept while they can follow
 * @param ends_with_superscript typing: what is written for it ends with a Tamil-Extended
 * superscript, eg `RR` -> `ரூ²`. The context is kept, so that a Vedic svara typed next goes before it
 * @returns `true` when the item itself was already written here (in `Other -> Brahmic`, a
 * vowel/mAtrA after a vyanjana is emitted as its mAtrA form here, so `step()` skips emitting the
 * standalone vowel)
 */
export function join(
  ctx: Ctx,
  text: string,
  kind: number = LIST_KIND_NONE,
  is_halant: boolean = false,
  matra: number = -1,
  has_next: boolean = false,
  ends_with_superscript: boolean = false
): boolean {
  const { mode, to } = ctx;
  if (mode === MODE_NONE) return false;
  if (mode === MODE_TYPING_TO_OTHER) kind = LIST_KIND_NONE;
  // the syllable is complete, an `anya` after it starts with an empty context
  if (kind === LIST_KIND_ANYA && ends_with_vyanjana_matra(ctx.prev_items)) clear_context(ctx);
  const { prev_items } = ctx;
  const { nuqta } = ctx.brahmic;
  let is_written = false;
  if (mode === MODE_BRAHMIC_TO_OTHER) {
    if (kind !== LIST_KIND_MATRA && !is_halant && ends_with_vyanjana(prev_items) && text !== nuqta)
      put_text(ctx.joiner);
  } else if (mode === MODE_OTHER_TO_BRAHMIC) {
    const start = output.at;
    const after_vyanjana = (prev_items & KIND_MASK) === LIST_KIND_VYANJANA;
    is_written = after_vyanjana && (kind === LIST_KIND_MATRA || kind === LIST_KIND_SVARA);
    if (is_written) {
      if (kind === LIST_KIND_SVARA) put_krama(to, matra);
      else put_text(text);
    } else if (
      ctx.include_inherent_vowel
        ? // the skipped halant is added when a vyanjana follows
          kind === LIST_KIND_VYANJANA && ends_with_vyanjana(prev_items)
        : // default transliteration behavior (without schwa deletion)
          after_vyanjana && !is_halant
    ) {
      put_text(ctx.joiner);
    }
    move_before_superscript(to, start, LIST_KIND_MATRA);
  }
  if (
    ctx.typing_mode &&
    !has_next &&
    kind !== LIST_KIND_VYANJANA &&
    !ends_with_superscript &&
    !is_after_superscript(to)
  ) {
    clear_context(ctx);
  } else {
    ctx.prev_items = push_item(prev_items, kind, text === nuqta);
    if (ctx.prev_count < MAX_PREV_ITEMS) ctx.prev_count++;
  }
  return is_written;
}
