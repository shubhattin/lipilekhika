/**
 * Tamil-Extended: an aspirated / voiced consonant is the Tamil consonant + a superscript number
 * (க² is ख), and the writer puts the halant, the mAtrA and the Vedic svaras **before** the
 * superscript (க்² is ख्, கி⁴ is घि). So going from it the superscript is read with the consonant
 * before these, and going to it these are written before the superscript already in the result.
 */
import { LIST_KIND_MATRA, LIST_KIND_VYANJANA, type ScriptData } from '../utils/get_script_data';
import { emit, emit_before_superscript, pop_superscript, type TransliterateCtx } from './context';
import {
  cp_at,
  cp_width,
  is_matra_cp,
  is_superscript,
  is_vedic_svara,
  krama_kind,
  krama_text
} from './helpers';

/** The index after the Vedic svaras (single UTF-16 units) at `index` */
function skip_vedic_svaras(text: string, index: number): number {
  while (is_vedic_svara(cp_at(text, index))) index++;
  return index;
}

/**
 * Step 1, from Tamil-Extended: the match followed by a superscript that comes after a halant or
 * a mAtrA and Vedic svaras, as the writer puts them before it:
 * `[halant | mAtrA | mAtrA mAtrA]? svara* superscript`
 *
 * eg. க்² (ख्), கி⁴ (घि), கொ⁴ (घो as ெ + ா), க॒॑⁴ (घ॒॑), க்॒² (ख्॒), கி॒⁴ (घि॒), ரு॒॑² (ऋ॒॑)
 *
 * In the match the superscript takes the place of these, which are read next. On a match sets
 * the superscript results of Step 1, `ctx.matched_superscript_index` (the loop skips it when it
 * gets there) and `ctx.matched_superscript_detached`.
 *
 * @param next_cps the code points that can continue the current match
 * @param matched_text the text of the current match
 * @param end index after the current match
 * @returns index in the map of the match with the superscript, `-1` if this is not the case
 */
export function ta_ext_match_with_superscript(
  ctx: TransliterateCtx,
  next_cps: number[],
  matched_text: string,
  end: number
): number {
  const { text, from } = ctx;
  let index = end;
  const sign_cp = cp_at(text, index);
  const is_matra = is_matra_cp(from, sign_cp);
  const has_sign = is_matra || (sign_cp !== -1 && String.fromCodePoint(sign_cp) === from.halant);
  if (has_sign) {
    index += cp_width(sign_cp);
    // mAtrA duplicates like O = E + A in gEA (or gO as visible when)
    const second_cp = cp_at(text, index);
    if (is_matra && is_matra_cp(from, second_cp)) index += cp_width(second_cp);
  }
  const svaras_start = index;
  index = skip_vedic_svaras(text, index);
  const superscript = cp_at(text, index);
  if (
    !(has_sign || index > svaras_start) ||
    !is_superscript(superscript) ||
    !next_cps.includes(superscript) ||
    // no superscript is being skipped, or (with only svaras in between) the skipped one
    // is inside this match: the ² of க்² in க்²ரு॑² (खृ॑)
    !(ctx.ta_ext_skip_index === -1 || (!has_sign && ctx.ta_ext_skip_index < end))
  )
    return -1;
  // With only svaras in between, a superscript already skipped inside this match
  // (the ² of க்² in க்²ரு॑²) makes up for the one after the svaras in the match
  // length, so the whole match is advanced over.
  ctx.matched_superscript_detached = !has_sign && ctx.ta_ext_skip_index === -1;
  ctx.matched_superscript_index = index;
  return from.map.by_text.get(matched_text + String.fromCharCode(superscript))!;
}

/**
 * Step 1, from Tamil-Extended: the match ends with a halant, or a halant + a letter, that cannot
 * be continued (ல் and ல்ர are the start of ல்ரி² ல்ரீ² (ऌ ॡ)), but the halant starts a mAtrA
 * ending in a superscript (்ரு² ்ரூ² ்ல்ரி² ்ல்ரீ²): stop the match before the halant, so ல்ரு² is
 * read as ல + ்ரு² (लृ) and ல்ல்ரி² as ல + ்ல்ரி² (लॢ, like க்ல்ரி² कॢ)
 *
 * @param matched_text the text of the current match, which the next character does not continue
 * @param end index after the current match
 * @returns index in the map of the text before the halant, `-1` if this is not the case
 */
export function ta_ext_split_before_halant_matra(
  from: ScriptData,
  text: string,
  matched_text: string,
  end: number
): number {
  const { by_text, kramas } = from.map;
  const halant_back =
    matched_text.at(-1) === from.halant ? 1 : matched_text.at(-2) === from.halant ? 2 : 0;
  if (
    halant_back === 0 ||
    matched_text.length <= halant_back ||
    text.substring(end - halant_back, end) !== matched_text.slice(-halant_back)
  )
    return -1;
  // the longest text from the halant up to the superscript (after Vedic svaras)
  let tail = matched_text.slice(-halant_back);
  while (true) {
    const cp = cp_at(text, end);
    if (cp === -1 || is_superscript(cp)) break;
    const longer = tail + String.fromCodePoint(cp);
    if (!by_text.has(longer)) break;
    tail = longer;
    end += cp_width(cp);
  }
  const superscript = cp_at(text, skip_vedic_svaras(text, end));
  if (!is_superscript(superscript)) return -1;
  const tail_krama = kramas[by_text.get(tail + String.fromCharCode(superscript)) ?? -1];
  return tail_krama?.length === 1 && krama_kind(from, tail_krama[0]) === LIST_KIND_MATRA
    ? (by_text.get(matched_text.slice(0, -halant_back)) ?? -1)
    : -1;
}

/**
 * The UTF-16 units of the matched text that are not advanced over: `1` when it ends with a
 * superscript that is not next to the rest of it in the input (it is skipped later, see
 * `ctx.ta_ext_skip_index`), else `0`.
 */
export function ta_ext_unconsumed_superscript_units(
  ctx: TransliterateCtx,
  matched_text: string,
  krama: readonly number[] | null
): number {
  // condtional subtarct 1 when a superscript number is present in the current match
  // (only relevant while skipping a Tamil-Extended superscript)
  return ctx.matched_superscript_detached ||
    (ctx.ta_ext_skip_index !== -1 &&
      matched_text.length > 1 &&
      krama_kind(ctx.from, krama?.[0] ?? -1) === LIST_KIND_VYANJANA &&
      is_superscript(matched_text.charCodeAt(matched_text.length - 1)))
    ? 1
    : 0;
}

/**
 * To Tamil-Extended, the result ends with a superscript: emits the texts of `krama`, a mAtrA /
 * halant or a Vedic svara goes before the superscript.
 */
export function emit_krama_after_superscript(ctx: TransliterateCtx, krama: readonly number[]) {
  const { to } = ctx;
  const pieces = krama.map((krama_index) => krama_text(to, krama_index));
  const last_piece = pieces[pieces.length - 1];
  if (
    krama_kind(to, krama[krama.length - 1]) === LIST_KIND_MATRA ||
    pieces.join('') === to.halant
  ) {
    emit_before_superscript(ctx, pieces);
  } else if (is_vedic_svara(last_piece.charCodeAt(last_piece.length - 1))) {
    const superscript = pop_superscript(ctx);
    for (const piece of [...pieces, superscript]) emit(ctx, piece);
  } else {
    for (const piece of pieces) emit(ctx, piece);
  }
}
