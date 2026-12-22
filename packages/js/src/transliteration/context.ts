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
import type { CustomOptionType, CustomRulesType } from './options';
import {
  ends_with_vyanjana,
  ends_with_vyanjana_matra,
  is_om_only_at_word_start,
  is_superscript,
  krama_text,
  push_item,
  KIND_MASK,
  MAX_PREV_ITEMS,
  ZWJ
} from './helpers';

/**
 * How the items read before (`prev_items`) are used, from the types of the two scripts.
 * They are in use in every mode but `MODE_NONE`.
 */
export type ContextMode = 0 | 1 | 2 | 3;
/** brahmic -> brahmic, or other -> other without typing: no context */
export const MODE_NONE = 0;
/** the inherent vowel (schwa) is written after a vyanjana */
export const MODE_BRAHMIC_TO_OTHER = 1;
/** a vowel after a vyanjana is its mAtrA, a vyanjana without a vowel takes the halant */
export const MODE_OTHER_TO_BRAHMIC = 2;
/** typing (`Normal`) into an `other` script: only the length of the context is used */
export const MODE_TYPING_TO_OTHER = 3;

/** Everything a transliteration call works with: the data, the options resolved once, and the
 * state of the pass over the input */
export type TransliterateCtx = {
  from: ScriptData;
  to: ScriptData;
  /** the prepared input text (typing aliases and the input replace rules applied) */
  text: string;
  /** UTF-16 index in `text` of the next character to read */
  pos: number;
  /** The output, in the pieces it was written in (the custom rules look at the last ones) */
  result: string[];
  custom_rules: CustomRulesType;
  mode: ContextMode;
  /** The last items read, see `push_item`. The kinds are the ones of the brahmic script of the
   * pair (in both directions), the texts were the ones of the input. */
  prev_items: number;
  /** How many of them there are. Typing: if this is 0, the external context can be cleared */
  prev_count: number;
  /** halant of the brahmic script of the pair, `''` if there is none */
  halant: string;
  /** nuqta of the brahmic script of the pair, `null` if it has none (or no brahmic side) */
  nuqta: string | null;
  typing_mode: boolean;
  include_inherent_vowel: boolean;
  use_native_numerals: boolean;
  is_from_tamil_ext: boolean;
  is_to_tamil_ext: boolean;
  /** The typing map of the target script when its keys are read: in typing mode, or with the
   * `normal_to_all:use_typing_chars` option */
  typing_map: TypingMap | null;
  /** The map that is read: `typing_map`, else the one of the source script */
  map: TextMap;
  om_only_at_word_start: boolean;
  /** the `all_to_normal:preserve_specific_chars` option, to `Normal`: the typing map of the source
   * script, whose keys are written for its custom characters */
  preserved_chars_map: TypingMap | null;
  /** `direct_replace` and input side `replace_prev_krama_keys` rules are applied after every
   * piece of a match */
  has_in_match_rules: boolean;
  /** the `all_to_sinhala:use_conjunct_enabling_halant` option, to `Sinhala` */
  sinhala_conjunct_halant: boolean;
  /** Index of a Tamil-Extended superscript that was read with the match before it (a halant, a
   * mAtrA or Vedic svaras are written in between), to be skipped when the loop gets there.
   * `-1` if none. Used when converting from tamil extended. Only the main loop writes it (from
   * the result of Step 1), the matcher reads it. */
  ta_ext_skip_index: number;
  /** Result of Step 1 (`match_text_to_krama`, which sets the two on every call, a second and
   * third return value without an allocation): index of the Tamil-Extended superscript read with
   * the match, which is not next to it in the input. `-1` if none */
  matched_superscript_index: number;
  /** Result of Step 1: only Vedic svaras are between the match and its superscript, and no
   * superscript was being skipped, so the superscript is not advanced over with the match */
  matched_superscript_detached: boolean;
};

export function create_transliterate_ctx(
  text: string,
  from: ScriptData,
  to: ScriptData,
  trans_options: CustomOptionType,
  custom_rules: CustomRulesType,
  typing_mode: boolean,
  use_native_numerals: boolean,
  include_inherent_vowel: boolean
): TransliterateCtx {
  let mode: ContextMode = MODE_NONE;
  if (from.script_type !== to.script_type)
    mode = from.script_type === 'brahmic' ? MODE_BRAHMIC_TO_OTHER : MODE_OTHER_TO_BRAHMIC;
  else if (typing_mode && to.script_type === 'other') mode = MODE_TYPING_TO_OTHER;
  const brahmic_side = mode === MODE_BRAHMIC_TO_OTHER ? from : to;

  const typing_map =
    typing_mode || trans_options['normal_to_all:use_typing_chars'] === true
      ? typing_map_of(to)
      : null;
  return {
    from,
    to,
    text,
    pos: 0,
    result: [],
    custom_rules,
    mode,
    prev_items: 0,
    prev_count: 0,
    halant: mode === MODE_NONE ? '' : brahmic_side.halant,
    nuqta: mode === MODE_NONE ? null : brahmic_side.nuqta,
    typing_mode,
    include_inherent_vowel,
    use_native_numerals,
    is_from_tamil_ext: from.script_name === 'Tamil-Extended',
    is_to_tamil_ext: to.script_name === 'Tamil-Extended',
    typing_map,
    map: typing_map ?? from.map,
    om_only_at_word_start: is_om_only_at_word_start(from, to),
    preserved_chars_map:
      trans_options['all_to_normal:preserve_specific_chars'] === true && to.script_name === 'Normal'
        ? typing_map_of(from)
        : null,
    has_in_match_rules: custom_rules.some(
      (rule) =>
        rule.use_replace !== true && (rule.type === 'direct_replace' || rule.check_in === 'input')
    ),
    sinhala_conjunct_halant:
      to.script_name === 'Sinhala' &&
      trans_options['all_to_sinhala:use_conjunct_enabling_halant'] === true,
    ta_ext_skip_index: -1,
    matched_superscript_index: -1,
    matched_superscript_detached: false
  };
}

/** Adds a piece to the result */
export function emit(ctx: TransliterateCtx, piece: string) {
  if (piece !== '') ctx.result.push(piece);
}

/** The result ends with a Tamil-Extended superscript (a mAtrA, halant or Vedic svara written
 * next goes before it) */
export const result_ends_with_superscript = (ctx: TransliterateCtx): boolean =>
  ctx.is_to_tamil_ext && is_superscript(ctx.result.at(-1)?.slice(-1).charCodeAt(0) ?? -1);

/** Takes the superscript off the end of the result */
export function pop_superscript({ result }: TransliterateCtx): string {
  const last_piece = result[result.length - 1];
  result[result.length - 1] = last_piece.slice(0, -1);
  return last_piece.slice(-1);
}

/** Adds the pieces before the superscript that the result ends with. Of a mAtrA that starts with
 * the halant (்ரு²) only the halant goes before it. */
export function emit_before_superscript(ctx: TransliterateCtx, pieces: string[]) {
  const superscript = pop_superscript(ctx);
  const { halant } = ctx.to;
  const [first, ...rest] = pieces;
  const ordered = first.startsWith(halant)
    ? [halant, superscript, first.slice(halant.length), ...rest]
    : [...pieces, superscript];
  for (const piece of ordered) emit(ctx, piece);
}

/** A halant or a mAtrA on its own */
function emit_vowel_sign(ctx: TransliterateCtx, sign: string) {
  if (result_ends_with_superscript(ctx)) emit_before_superscript(ctx, [sign]);
  else emit(ctx, sign);
}

export function clear_context(ctx: TransliterateCtx) {
  ctx.prev_items = 0;
  ctx.prev_count = 0;
}

/** brahmic -> other: the inherent vowel of the vyanjana before the item, when the item is not
 * its mAtrA or halant */
function emit_pending_schwa(ctx: TransliterateCtx, item_text: string, item_kind: number) {
  const { halant } = ctx;
  if (
    item_kind !== LIST_KIND_MATRA &&
    // vyanjana or vyanjana, nuqta
    ends_with_vyanjana(ctx.prev_items) &&
    // two special cases to ignore
    item_text !== halant &&
    (ctx.nuqta === null || item_text !== ctx.nuqta) &&
    (!ctx.is_from_tamil_ext || !item_text.startsWith(halant))
  ) {
    emit(ctx, ctx.to.schwa_character);
  }
}

/**
 * other -> brahmic: a vowel after a vyanjana is written as its mAtrA, else the vyanjana takes
 * the halant.
 * @returns `true` when the item (the mAtrA) was written to the result here
 */
function join_to_prev_vyanjana(
  ctx: TransliterateCtx,
  item_text: string,
  item_kind: number,
  item_matra_idx: number
): boolean {
  const prev_is_vyanjana = (ctx.prev_items & KIND_MASK) === LIST_KIND_VYANJANA;
  if (prev_is_vyanjana && (item_kind === LIST_KIND_MATRA || item_kind === LIST_KIND_SVARA)) {
    emit_vowel_sign(
      ctx,
      item_kind === LIST_KIND_SVARA ? krama_text(ctx.to, item_matra_idx) : item_text
    );
    return true;
  }
  if (
    ctx.include_inherent_vowel
      ? // the skipped halant is added when a vyanjana follows
        item_kind === LIST_KIND_VYANJANA && ends_with_vyanjana(ctx.prev_items)
      : // default transliteration behavior (without schwa deletion)
        prev_is_vyanjana && item_kind !== LIST_KIND_MATRA && item_text !== ctx.halant
  ) {
    emit_vowel_sign(ctx, ctx.halant);
    if (ctx.sinhala_conjunct_halant) ctx.result[ctx.result.length - 1] += ZWJ;
  }
  return false;
}

/** The typing mode context clear, then the item is added to the context */
function update_prev_items(
  ctx: TransliterateCtx,
  item_text: string,
  item_kind: number,
  has_next: boolean,
  emits_superscript: boolean
) {
  if (
    // custom typing mode context clear logic
    ctx.typing_mode &&
    // only clear context if there are no next characters
    !has_next &&
    // the case below is to enable typing of _, ' (Vedic svara chihnas too)
    !(ctx.is_to_tamil_ext && (emits_superscript || result_ends_with_superscript(ctx))) &&
    // do not clear the context only if case where the current added element is a vyanjana
    item_kind !== LIST_KIND_VYANJANA
  ) {
    clear_context(ctx);
  } else if (item_text !== '') {
    ctx.prev_items = push_item(ctx.prev_items, item_kind, item_text === ctx.nuqta);
    if (ctx.prev_count < MAX_PREV_ITEMS) ctx.prev_count++;
  }
}

/**
 * Called before an item is written: writes what the context still owes (the inherent vowel, the
 * halant, or the item itself as a mAtrA), then adds the item to the context.
 *
 * @param item_text text of the current item
 * @param item_kind `ListKind` (`LIST_KIND_*`) of the current item
 * @param item_matra_idx linked mAtrA krama index if `item_kind === LIST_KIND_SVARA`, else `-1`
 * @param has_next whether more keys can follow the item (typing mode: context is kept while true)
 * @param emits_superscript the text of the current item (emitted after this call)
 * ends with a Tamil-Extended superscript, eg `RR` -> `ரூ²`. Like when the superscript is already
 * the last character, the typing context is kept so that a Vedic svara typed next goes before it.
 * @return flag to indicate if the result concat has to be done as it already is concatenated here.
 */
export function prev_context_cleanup(
  ctx: TransliterateCtx,
  item_text: string,
  item_kind: number,
  item_matra_idx: number = -1,
  has_next: boolean = false,
  emits_superscript: boolean = false
): boolean {
  // the syllable is complete, an `anya` after it starts with an empty context
  if (item_kind === LIST_KIND_ANYA && ends_with_vyanjana_matra(ctx.prev_items)) clear_context(ctx);
  let is_written = false;
  if (ctx.mode === MODE_BRAHMIC_TO_OTHER) emit_pending_schwa(ctx, item_text, item_kind);
  else if (ctx.mode === MODE_OTHER_TO_BRAHMIC)
    is_written = join_to_prev_vyanjana(ctx, item_text, item_kind, item_matra_idx);
  update_prev_items(ctx, item_text, item_kind, has_next, emits_superscript);
  return is_written;
}

/** After the last character: the inherent vowel / halant still owed to a trailing vyanjana.
 * Nothing is added to the context. */
export function flush_prev_context(ctx: TransliterateCtx) {
  if (ctx.mode === MODE_BRAHMIC_TO_OTHER) emit_pending_schwa(ctx, '', LIST_KIND_NONE);
  else if (ctx.mode === MODE_OTHER_TO_BRAHMIC) join_to_prev_vyanjana(ctx, '', LIST_KIND_NONE, -1);
}
