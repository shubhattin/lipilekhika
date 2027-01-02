/**
 * From Tamil-Extended: an aspirated / voiced consonant is the Tamil consonant + a superscript number
 * (க² is ख), and the writer puts the halant, the mAtrA and the Vedic svaras **before** the
 * superscript (க்² is ख्, கி⁴ is घि). So the superscript is read with the consonant before these.
 * (Going to it these are written before the superscript, see `move_before_superscript`.)
 */
import { KRAMA_HALANT_IDX, LIST_KIND_MATRA } from '../utils/get_script_data';
import type { Ctx } from './context';
import {
  cp_at,
  cp_width,
  is_matra_cp,
  is_superscript,
  is_vedic_svara,
  krama_kind,
  krama_of_cp,
  next_text
} from './helpers';

/** The index after the Vedic svaras (single UTF-16 units) at `index` */
function skip_vedic_svaras(text: string, index: number): number {
  while (is_vedic_svara(cp_at(text, index))) index++;
  return index;
}

/**
 * Peeks ahead past an intervening halant/mAtrA and Vedic svaras to find a trailing superscript
 * belonging to `match_index` (which currently ends at `ctx.pos`):
 * `[halant | mAtrA | mAtrA mAtrA]? svara* superscript`
 *
 * Examples: க்² (ख्), கி⁴ (घि), கொ⁴ (घो as ெ + ா), க॒॑⁴ (घ॒॑), க்॒² (ख्॒), கி॒⁴ (घि॒), ரு॒॑² (ऋ॒॑)
 *
 * Key trick: `ctx.pos` is **not** moved past the halant/mAtrA/svaras. Only the superscript's index
 * is stored in `ctx.skipped_superscript`, so the consonant+superscript is emitted now, the next
 * iteration reads the halant/mAtrA/svaras normally, and `step` / `ta_ext_walk` skips that
 * superscript when `ctx.pos` reaches it.
 *
 * @returns index in the map of the match with the superscript, `-1` if this is not the case
 */
function match_with_later_superscript(ctx: Ctx, match_index: number): number {
  const { text, from, pos, skipped_superscript } = ctx;
  let index = pos;
  let sign_cp = cp_at(text, index);
  if (krama_of_cp(from, sign_cp) === KRAMA_HALANT_IDX) index += cp_width(sign_cp);
  else
    // Up to 2 mAtrA code points for split/two-part vowel signs (e.g. கொ⁴ = க + ெ + ா + ⁴)
    for (let i = 0; i < 2 && is_matra_cp(from, sign_cp); i++) {
      index += cp_width(sign_cp);
      sign_cp = cp_at(text, index);
    }
  const has_sign = index > pos;
  index = skip_vedic_svaras(text, index);
  const superscript = cp_at(text, index);
  if (
    index === pos ||
    !is_superscript(superscript) ||
    // Why overwriting `skipped_superscript` is allowed when `!has_sign && skipped_superscript < pos`:
    // in `க்²ரு॑²` (`खृ॑`), `க்²` set `skipped_superscript` to the first `²`. On the next token
    // (`்ரு²`), `ta_ext_walk` already stepped past that first `²` (`skipped_superscript < pos`),
    // matched `்ரு`, and now only the Vedic svara `॑` (`!has_sign`) precedes the second `²`.
    (skipped_superscript !== -1 && (has_sign || skipped_superscript >= pos))
  )
    return -1;
  const with_superscript = next_text(from.map, match_index, superscript);
  if (with_superscript !== -1) ctx.skipped_superscript = index;
  return with_superscript;
}

/**
 * The match ends with a halant, or a halant + a letter, that cannot be continued (ல் and ல்ர are the
 * start of ல்ரி² ல்ரீ² (ऌ ॡ)), but the halant starts a mAtrA ending in a superscript (்ரு² ்ரூ² ்ல்ரி²
 * ்ல்ரீ²): stop the match before the halant, so ல்ரு² is read as ல + ்ரு² (लृ) and ல்ல்ரி² as
 * ல + ்ல்ரி² (लॢ, like க்ல்ரி² कॢ)
 *
 * @param matched_text the text of the current match, which the character at `ctx.pos` does not
 * continue. If it is stopped, `ctx.pos` is moved before the halant.
 * @returns index in the map of the text before the halant, `-1` if this is not the case
 */
function split_before_halant_matra(ctx: Ctx, matched_text: string): number {
  const { text, from } = ctx;
  const { by_text, kramas } = from.map;
  const halant_back =
    matched_text.at(-1) === from.halant ? 1 : matched_text.at(-2) === from.halant ? 2 : 0;
  const tail = matched_text.slice(-halant_back);
  let end = ctx.pos;
  // Ensure `tail` sits verbatim right before `ctx.pos` (no skipped superscript in between)
  if (
    halant_back === 0 ||
    matched_text.length <= halant_back ||
    text.substring(end - halant_back, end) !== tail
  )
    return -1;
  // Walk from the halant through the trie to the superscript (past any Vedic svaras)
  let matra_idx = by_text.get(tail) ?? -1;
  if (matra_idx === -1) return -1;
  for (let cp = cp_at(text, end); !is_superscript(cp); cp = cp_at(text, end)) {
    const next = next_text(from.map, matra_idx, cp);
    if (next === -1) break;
    matra_idx = next;
    end += cp_width(cp);
  }
  const superscript = cp_at(text, skip_vedic_svaras(text, end));
  const matra =
    kramas[is_superscript(superscript) ? next_text(from.map, matra_idx, superscript) : -1];
  if (matra?.length !== 1 || krama_kind(from, matra[0]) !== LIST_KIND_MATRA) return -1;
  const head = by_text.get(matched_text.slice(0, -halant_back)) ?? -1;
  if (head !== -1) ctx.pos -= halant_back;
  return head;
}

/**
 * Follows the map from its text `match_index` to the longest text, and moves `ctx.pos` with it.
 *
 * A superscript already consumed by the previous token (`ctx.skipped_superscript`) is skipped
 * mid-walk so compound signs written across it still match: e.g. in `க்⁴ரு²` (`ghR`), `க⁴`
 * consumed `⁴`, and this walk reads `்` + (skips `⁴`) + `ரு²` as the mAtrA `்ரு²` (`ृ`).
 *
 * @returns index in the map, `-1` if no match
 */
export function ta_ext_walk(ctx: Ctx, match_index: number): number {
  const { text, map } = ctx;
  while (true) {
    let cp = cp_at(text, ctx.pos);
    if (ctx.skipped_superscript !== -1 && is_superscript(cp)) {
      // Skip if this is the already-consumed superscript; otherwise it is a new superscript
      // belonging to this match (e.g. the ending `²` of `்ரு²`), so advance the trie with it.
      if (ctx.pos !== ctx.skipped_superscript) match_index = next_text(map, match_index, cp);
      if (match_index === -1) return -1;
      cp = cp_at(text, ++ctx.pos);
    }
    if (map.next_cps[match_index] === null) return match_index;
    let index = match_with_later_superscript(ctx, match_index);
    if (index !== -1) return index;
    const next = next_text(map, match_index, cp);
    if (next === -1) {
      index = cp === -1 ? -1 : split_before_halant_matra(ctx, map.texts[match_index]);
      return index === -1 ? match_index : index;
    }
    match_index = next;
    ctx.pos += cp_width(cp);
  }
}
