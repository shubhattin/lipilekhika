import type { ScriptData } from '../utils/get_script_data';
import { prev_index } from '../utils/get_script_data/char_table';
import type { Ctx } from './context';
import { cp_at, find_krama, krama_of_cp, krama_text, ZWJ, ZWNJ } from './helpers';
import { last_piece, output, put_text } from './output_buffer';

/** The krama of the character of the input at `index`, `-1` if none */
const krama_at = (ctx: Ctx, index: number): number => krama_of_cp(ctx.from, cp_at(ctx.text, index));

/**
 * Rolls back the last `count` emitted pieces in `output.units` and writes `krama` in their place.
 * (`output.pieces` records the starting UTF-16 offset of each emitted piece so rollback works
 * regardless of each piece's UTF-16 length.)
 */
function replace_last_pieces(count: number, krama: readonly number[], to: ScriptData) {
  output.at = output.pieces!.splice(-count)[0] ?? output.at;
  for (const k of krama) put_text(krama_text(to, k));
}

/**
 * Whether `prev` (krama indexes) is what was read before the end of the match.
 *
 * The letters read, not the input characters: the end of `prev` is compared with the krama of
 * this match (a Tamil-Extended ்ரு² (ृ) starts with the halant character but is no halant, a
 * Sinhala ඟ is ङ्ग), the rest with the characters before the match
 */
function was_read(
  ctx: Ctx,
  prev: readonly number[],
  match_krama: readonly number[],
  match_start: number
): boolean {
  let i = prev.length - 1;
  for (let m = match_krama.length - 1; m >= 0 && i >= 0; m--) {
    if (match_krama[m] < 0) continue;
    if (match_krama[m] !== prev[i--]) return false;
  }
  for (let index = match_start; i >= 0; i--) {
    // step back by characters, not UTF-16 units (non-BMP scripts like Brahmi)
    index = prev_index(ctx.text, index);
    if (krama_at(ctx, index) !== prev[i]) return false;
  }
  return true;
}

/**
 * Applies the custom rules after a match (`next_in_match` is `undefined`), or between two pieces
 * of one match, `next_in_match` then is the krama of the next piece.
 * @param match_start index of the first character of the match in the input, `ctx.pos` is after it
 * @param match_krama the krama of the match read so far (all of it after the match)
 */
export function apply_custom_rules(
  ctx: Ctx,
  match_start: number,
  match_krama: readonly number[],
  next_in_match?: number
) {
  const { custom_rules, text, pos, to } = ctx;
  const next_char = next_in_match === undefined ? text[pos] : undefined;
  for (const rule of custom_rules!) {
    if (rule.type === 'replace_prev_krama_keys') {
      // `prev` was read before, a `following` comes next
      if (
        rule.following.includes(next_in_match ?? krama_at(ctx, pos)) &&
        was_read(ctx, rule.prev, match_krama, match_start)
      )
        replace_last_pieces(rule.prev.length, rule.replace_with, to);
      continue;
    }
    // a joiner is not added next to one already in the text (the Sinhala conjunct ZWJ before a
    // ZWJ, or before a ZWNJ asking for no conjunct)
    if (rule.replace_text?.endsWith(ZWJ) && (next_char === ZWJ || next_char === ZWNJ)) continue;
    const piece = last_piece();
    if (piece !== '' && rule.to_replace.includes(find_krama(to, piece))) {
      // (`replace_text` takes precedence over `replace_with` when present)
      replace_last_pieces(1, rule.replace_text ? [] : rule.replace_with, to);
      if (rule.replace_text) put_text(rule.replace_text);
    }
  }
}
