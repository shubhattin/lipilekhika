// `lipilekhika/effect/typing`: the script data lookups of `lipilekhika/typing` as `Effect`s. The
// typing context (`createTypingContext` and the input event handlers) has no Effect version: it
// is synchronous, stateful UI code, use it from `lipilekhika/typing`.
import type { Effect } from 'effect';
import type { ScriptLangType } from 'lipilekhika';
import { fromLipiError, type InvalidScriptError } from 'lipilekhika/effect';
import {
  getScriptInputTexts as getScriptInputTextsCore,
  getScriptKramaData as getScriptKramaDataCore,
  getScriptTypingDataMap as getScriptTypingDataMapCore
} from 'lipilekhika/typing';
import { attemptSync, onlyTags } from './internal';

const toInvalidScriptError = onlyTags(fromLipiError, ['InvalidScriptError']);

/**
 * The krama (the ordered list of characters) of a script, to compare two scripts (a Brahmic
 * script's krama lines up with another's).
 * @returns `[text, type]` of every character. Fails with an `InvalidScriptError` for a name which
 * is not a script or language.
 */
export const getScriptKramaData = (
  script: ScriptLangType
): Effect.Effect<ReturnType<typeof getScriptKramaDataCore>, InvalidScriptError> =>
  attemptSync(() => getScriptKramaDataCore(script), toInvalidScriptError);

/**
 * Every text a script reads when converting from it (`R^i` beside `RRi` in ITRANS).
 * @returns The texts. Fails with an `InvalidScriptError` for a name which is not a script or
 * language.
 */
export const getScriptInputTexts = (
  script: ScriptLangType
): Effect.Effect<string[], InvalidScriptError> =>
  attemptSync(() => getScriptInputTextsCore(script), toInvalidScriptError);

/**
 * The typing data map of a script: what to type for each of its characters.
 * @returns The typing data map. Fails with an `InvalidScriptError` for a name which is not a
 * script or language.
 */
export const getScriptTypingDataMap = (
  script: ScriptLangType
): Effect.Effect<ReturnType<typeof getScriptTypingDataMapCore>, InvalidScriptError> =>
  attemptSync(() => getScriptTypingDataMapCore(script), toInvalidScriptError);
