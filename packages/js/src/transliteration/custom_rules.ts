import type { ScriptData } from '../utils/get_script_data';
import type { CustomRule, CustomRulesType } from './options';
import type { TransliterateCtx } from './context';
import { prev_index } from '../utils/get_script_data/char_table';
import { cp_at, find_krama, krama_text, ZWJ, ZWNJ } from './helpers';

const texts_of = (krama: readonly number[], script_data: ScriptData): string[] =>
  krama.map((krama_index) => krama_text(script_data, krama_index));

/** Apply replacement rules using direct replaceAll method if exist */
export const apply_custom_replace_rules = (
  text: string,
  script_data: ScriptData,
  rules: CustomRulesType,
  allowed_input_rule_type: CustomRule['check_in']
) => {
  for (const rule of rules) {
    if (rule.use_replace !== true || rule.check_in !== allowed_input_rule_type) continue;
    const replace_with = texts_of(rule.replace_with, script_data).join('');
    if (rule.type === 'replace_prev_krama_keys') {
      const prev = texts_of(rule.prev, script_data).join('');
      for (const following of texts_of(rule.following, script_data))
        if (following) text = text.replaceAll(prev + following, replace_with + following);
    } else {
      for (const group of rule.to_replace)
        text = text.replaceAll(
          texts_of(group, script_data).join(''),
          rule.replace_text ?? replace_with
        );
    }
  }
  return text;
};

type ReplacePrevKramaKeysRule = Extract<CustomRule, { type: 'replace_prev_krama_keys' }>;
type DirectReplaceRule = Extract<CustomRule, { type: 'direct_replace' }>;

/** The krama of the character of the input at `index`, `-1` if none */
const krama_at = (ctx: TransliterateCtx, index: number): number =>
  index < 0 || index >= ctx.text.length
    ? -1
    : find_krama(ctx.from, String.fromCodePoint(cp_at(ctx.text, index)));

/** Whether the pieces of the result before the last `skipped` ones are the texts of `krama` */
const result_has_krama = (
  { result }: TransliterateCtx,
  krama: readonly number[],
  script_data: ScriptData,
  skipped: number
): boolean =>
  krama.every((krama_index, i) => {
    const piece = result.at(i - krama.length - skipped);
    return !!piece && find_krama(script_data, piece) === krama_index;
  });

/** Writes `pieces` in place of the last `count` ones of the result */
const rewrite_tail = ({ result }: TransliterateCtx, count: number, pieces: string[]) =>
  result.splice(-count, count, ...pieces.filter(Boolean));

/**
 * Whether `prev` (krama indexes) is what was read before the end of the match.
 *
 * The letters read, not the input characters: the end of `prev` is compared with the krama of
 * this match (a Tamil-Extended ்ரு² (ृ) starts with the halant character but is no halant, a
 * Sinhala ඟ is ङ्ग), the rest with the characters before the match
 */
function prev_krama_matches_input(
  ctx: TransliterateCtx,
  prev: readonly number[],
  match_krama: readonly number[],
  match_start: number
): boolean {
  let match_krama_index = match_krama.length;
  let input_index = match_start;
  for (let i = prev.length - 1; i >= 0; i--) {
    const expected = prev[i];
    while (match_krama_index > 0 && match_krama[match_krama_index - 1] < 0) match_krama_index--;
    if (match_krama_index > 0) {
      if (match_krama[--match_krama_index] !== expected) return false;
      continue;
    }
    // step back by characters, not UTF-16 units (non-BMP scripts like Brahmi)
    input_index = prev_index(ctx.text, input_index);
    if (krama_at(ctx, input_index) !== expected) return false;
  }
  return true;
}

/** `replace_prev_krama_keys` checked in the input: `prev` read before, a `following` read next */
function apply_prev_krama_rule_on_input(
  ctx: TransliterateCtx,
  rule: ReplacePrevKramaKeysRule,
  match_start: number,
  next_index: number,
  match_krama: readonly number[],
  next_in_match: number | undefined
) {
  if (
    rule.following.includes(next_in_match ?? krama_at(ctx, next_index)) &&
    prev_krama_matches_input(ctx, rule.prev, match_krama, match_start)
  )
    rewrite_tail(ctx, rule.prev.length, texts_of(rule.replace_with, ctx.to));
}

/** `replace_prev_krama_keys` checked in the output: in this approch we will have check backwards */
function apply_prev_krama_rule_on_output(ctx: TransliterateCtx, rule: ReplacePrevKramaKeysRule) {
  const { result, to } = ctx;
  const last_piece = result.at(-1);
  if (
    last_piece &&
    rule.following.includes(find_krama(to, last_piece)) &&
    result_has_krama(ctx, rule.prev, to, 1)
  )
    rewrite_tail(ctx, rule.prev.length + 1, [...texts_of(rule.replace_with, to), last_piece]);
}

/** `direct_replace`: the end of the result is one of the `to_replace` groups */
function apply_direct_replace_rule(
  ctx: TransliterateCtx,
  rule: DirectReplaceRule,
  next_index: number,
  next_in_match: number | undefined
) {
  const lookup_data = rule.check_in === 'output' ? ctx.to : ctx.from;
  // a joiner is not added next to one already in the text (the Sinhala conjunct ZWJ before a
  // ZWJ, or before a ZWNJ asking for no conjunct)
  if (next_in_match === undefined && rule.replace_text?.endsWith(ZWJ)) {
    const next_char = ctx.text[next_index];
    if (next_char === ZWJ || next_char === ZWNJ) return;
  }
  const group = rule.to_replace.find((group) => result_has_krama(ctx, group, lookup_data, 0));
  if (group)
    rewrite_tail(
      ctx,
      group.length,
      // (a text is not krama specific for a certain script)
      rule.replace_text ? [rule.replace_text] : texts_of(rule.replace_with, lookup_data)
    );
}

/**
 * Applies the custom rules after a match (`next_in_match` is `undefined`), or between two pieces
 * of one match (only the rules that can apply there: `direct_replace` and the input side
 * `replace_prev_krama_keys`), `next_in_match` then is the krama of the next piece.
 * @param match_start index of the first character of the match in the input
 * @param next_index index of the character after the match (read when `next_in_match` is `undefined`)
 * @param match_krama the krama of the match read so far (all of it after the match)
 */
export function apply_custom_trans_rules(
  ctx: TransliterateCtx,
  match_start: number,
  next_index: number,
  match_krama: readonly number[],
  next_in_match?: number
) {
  for (const rule of ctx.custom_rules) {
    if (rule.use_replace === true) continue;
    if (rule.type === 'direct_replace') {
      apply_direct_replace_rule(ctx, rule, next_index, next_in_match);
    } else if (rule.check_in === 'input') {
      apply_prev_krama_rule_on_input(
        ctx,
        rule,
        match_start,
        next_index,
        match_krama,
        next_in_match
      );
    } else if (next_in_match === undefined) {
      // the output side rule sees whole matches only, not the pieces of one
      apply_prev_krama_rule_on_output(ctx, rule);
    }
  }
}
