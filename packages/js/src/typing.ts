import { normalizeScriptOrThrow } from './utils/errors';
import {
  LIST_KIND_ANYA,
  LIST_KIND_MATRA,
  LIST_KIND_NONE,
  LIST_KIND_SVARA,
  LIST_KIND_VYANJANA,
  getScriptData,
  typing_map_of
} from './utils/get_script_data';
import { single_code_point } from './utils/get_script_data/char_table';
import { create_ctx } from './transliteration/context';
import {
  checkpoint_for,
  new_checkpoints,
  transliterate_typing
} from './transliteration/transliterate';
import { is_fully_read } from './transliteration/matcher';
import { TYPING_ALIASES, is_om_only_at_word_start, is_word_cp } from './transliteration/helpers';
import { output, output_text } from './transliteration/output_buffer';
import type { ScriptLangType } from './types';
import { is_surrogate_code_point } from './utils/validate_input';
import {
  checkBooleanOption,
  resolveTypingContextOptions,
  DEFAULT_AUTO_CONTEXT_CLEAR_TIME_MS,
  DEFAULT_INCLUDE_INHERENT_VOWEL,
  DEFAULT_USE_NATIVE_NUMERALS,
  resolveAutoContextClearTimeMs
} from './utils/typing_options';
export type { LipiErrorCode } from './utils/errors';

export {
  DEFAULT_AUTO_CONTEXT_CLEAR_TIME_MS,
  DEFAULT_INCLUDE_INHERENT_VOWEL,
  DEFAULT_USE_NATIVE_NUMERALS,
  resolveAutoContextClearTimeMs
};

export type TypingContextOptions = {
  /** The time in milliseconds after which the context will be cleared automatically.
   * `0` clears it after any pause (a key a whole millisecond or more after the previous one),
   * `Infinity` never. A negative number or `NaN` throws a `RangeError`.
   * @default 4500ms
   */
  autoContextClearTimeMs?: number;
  /** @deprecated Misspelled name of `autoContextClearTimeMs`, which is used when both are set */
  autoContextTClearTimeMs?: number;
  /** Use native numerals in transliteration/typing
   * @default true
   */
  useNativeNumerals?: boolean;
  /** Include inherent vowels(schwa character) in transliteration/typing
   *
   * `true` : `k` -> `क` (Eg. Hindi, Bengali, Gujarati, etc.)
   *
   * `false` : `k` -> `क्` (Default Behavior in transliteration. Eg. Sanskrit, Telugu, Tamil, Kannada, etc)
   *
   * @default false
   */
  includeInherentVowel?: boolean;
};

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/**
 * Typing keeps the input of the current context: a key transliterates it from the last token on
 * (see `Checkpoints`), an option change all of it. The context is cleared at a space or
 * punctuation, but a long run of letters would keep growing. Once the context input is `CONTEXT_TRIM_LENGTH` keys (code points) long, its start is
 * committed, keeping about the last `CONTEXT_KEEP_LENGTH` (see `commitContextStart`).
 * Counted in code points, like the Rust and Go versions, so all of them commit at the same keys.
 */
const CONTEXT_TRIM_LENGTH = 64;
const CONTEXT_KEEP_LENGTH = 32;
/** Number of split points tried for one commit */
const CONTEXT_TRIM_TRIES = 4;

/** UTF-16 index of the code point before index `i` of `text` */
const prevCodePointIndex = (text: string, i: number) =>
  i > 1 && isLowSurrogate(text.charCodeAt(i - 1)) && isHighSurrogate(text.charCodeAt(i - 2))
    ? i - 2
    : i - 1;

/** A monotonic clock in milliseconds; the wall clock where there is no `performance` global */
const clock: { now(): number } = globalThis.performance ?? Date;

/** `ready` of every typing context (deprecated): the script data is part of the package */
const READY: Promise<void> = Promise.resolve();

export type TypingDiff = {
  /**
   * These number of characters need to be deleted from the current "app" input state.
   *
   * Counted in UTF-16 code units (like `string.length`), so it can be used directly with
   * `string.slice` and input selection offsets. A character outside the BMP (eg. Brahmi `𑀓`)
   * counts as 2.
   */
  to_delete_chars_count: number;
  /** These characters need to be added to the current "app" input state */
  diff_add_text: string;
  /** Remaining internal context length (0 means context was cleared) */
  context_length: number;
};

/**
 * Creates a stateful isolated context for character by character input typing.
 * This is the main function which returns the `diff`, different realtime schems can be implemented using this.
 *
 * The context is ready as soon as it is created: the script data is part of the package, so
 * `takeKeyInput` can be called right away (no `await ctx.ready` needed).
 * @param typing_lang - The script/language to type in
 * @param options - The options for the typing context
 * @returns A closed over context object with the following methods:
 */
export function createTypingContext(typing_lang: ScriptLangType, options?: TypingContextOptions) {
  const normalized_typing_lang = normalizeScriptOrThrow(typing_lang);
  const resolved_options = resolveTypingContextOptions(options);

  /** The input of the context which the last key did not change (kept for a change of the options
   * and `commitContextStart`) */
  let settled_input = '';
  /** The rest of it, from where the last key resumed on (one or two tokens), and its output */
  let curr_input = '';
  let curr_output = '';
  /** The key before the whole input is a letter of the same word: its context was cleared as no key
   * changes it any more, or committed. (Between two romanizations ॐ is read only at the start of a
   * word, `ctx.starts_in_word` tells it for the start of `curr_input`.) */
  let context_starts_in_word = false;
  let checkpoints = new_checkpoints();

  /** length of the whole input in code points (keys) */
  let curr_input_length = 0;
  let curr_context_length = 0;
  /** `curr_input_length` at which `commitContextStart` is tried next */
  let next_trim_length = CONTEXT_TRIM_LENGTH;

  const auto_context_clear_time_ms = resolved_options.auto_context_clear_time_ms;
  /** `clock.now()` of the last key: a monotonic clock, like `Instant` in the Rust context */
  let last_time_ms: number | null = null;

  // The script data, the typing map and the lookup tables are prepared here, once, so that every
  // key is only the transliteration of the context.
  const ctx = create_ctx(getScriptData('Normal'), getScriptData(normalized_typing_lang), true);
  ctx.use_native_numerals = resolved_options.use_native_numerals;
  ctx.include_inherent_vowel = resolved_options.include_inherent_vowel;
  const aliases = TYPING_ALIASES[normalized_typing_lang];
  const reads_om_at_word_start = is_om_only_at_word_start(ctx.from, ctx.to);

  /** Whether what is typed after the first `end` units of `input` goes on in a word */
  const endsInWord = (input: string, end: number) =>
    reads_om_at_word_start && is_word_cp(input.codePointAt(prevCodePointIndex(input, end))!);

  function clearContext() {
    last_time_ms = null;
    settled_input = '';
    curr_input = '';
    curr_output = '';
    context_starts_in_word = false;
    resetCheckpoints();
    curr_input_length = 0;
    curr_context_length = 0;
    next_trim_length = CONTEXT_TRIM_LENGTH;
  }

  function resetCheckpoints() {
    checkpoints = new_checkpoints();
    ctx.starts_in_word = context_starts_in_word;
  }

  /** Transliterates `input` from its start. The result is left in `output`. */
  function transliterateInput(input: string, starts_in_word = context_starts_in_word) {
    resetCheckpoints();
    ctx.starts_in_word = starts_in_word;
    return transliterate_typing(ctx, input, checkpoints.end, new_checkpoints());
  }

  /** Goes back to the start of the context: the next key transliterates all of the input again.
   * (Called before an option is changed.) */
  function restartContext() {
    if (settled_input !== '') {
      curr_input = settled_input + curr_input;
      settled_input = '';
      // the output of the settled input was not kept, this is what was typed so far
      transliterateInput(curr_input);
      curr_output = output_text();
    }
    resetCheckpoints();
  }

  /**
   * Commits the start of a long context, so that a long run of letters does not make each key
   * slower (quadratic time). The input is split into a head and the last `CONTEXT_KEEP_LENGTH`
   * of it, the split is only used when it does not change anything: the head and the tail
   * transliterated on their own give the current output, and the tail keeps the whole context.
   * The head's output is then final, the context continues with the tail.
   */
  function commitContextStart() {
    restartContext();
    // start of the last `CONTEXT_KEEP_LENGTH` code points, each try moves one code point back
    let split = curr_input.length;
    for (let i = 0; i < CONTEXT_KEEP_LENGTH; i++) split = prevCodePointIndex(curr_input, split);
    for (
      let tries = 0;
      tries < CONTEXT_TRIM_TRIES && split > 0;
      tries++, split = prevCodePointIndex(curr_input, split)
    ) {
      const tail_input = curr_input.substring(split);
      const tail_starts_in_word = endsInWord(curr_input, split);
      const tail_context_length = transliterateInput(tail_input, tail_starts_in_word);
      const tail_output = output_text();
      if (
        tail_output === '' ||
        tail_context_length !== curr_context_length ||
        !curr_output.endsWith(tail_output)
      )
        continue;
      // The inherent vowel option is only for the last vyanjana of the text, not for the one of the
      // head (`kkk` is क्क्क, its head `kk` on its own would be क्क)
      const { include_inherent_vowel } = ctx;
      ctx.include_inherent_vowel = false;
      transliterateInput(curr_input.substring(0, split));
      ctx.include_inherent_vowel = include_inherent_vowel;
      if (output_text() + tail_output !== curr_output) continue;
      curr_input = tail_input;
      curr_input_length = CONTEXT_KEEP_LENGTH + tries;
      curr_output = tail_output;
      next_trim_length = CONTEXT_TRIM_LENGTH;
      context_starts_in_word = tail_starts_in_word;
      resetCheckpoints();
      return;
    }
    // no split point found, try again after some more keys
    next_trim_length = curr_input_length + CONTEXT_KEEP_LENGTH;
  }
  /**
   * Accepts character by character input and returns the diff
   * @param key  The key to take input for
   * @returns The diff of the previous and current output
   */
  function takeKeyInput(key: string): TypingDiff {
    // one code point, so that a key outside the BMP (a surrogate pair) is not split
    let first_code_point = key?.codePointAt(0);
    if (first_code_point === undefined) {
      // an empty key changes nothing (not even the idle timer)
      return { to_delete_chars_count: 0, diff_add_text: '', context_length: curr_context_length };
    }
    // a lone surrogate is U+FFFD, as in the Rust based contexts (a Rust string can not hold one)
    if (is_surrogate_code_point(first_code_point)) first_code_point = 0xfffd;
    const curr_time_ms = clock.now();
    // in whole milliseconds, like the Rust context (`Duration::as_millis`)
    if (
      last_time_ms !== null &&
      Math.floor(curr_time_ms - last_time_ms) > auto_context_clear_time_ms
    ) {
      clearContext();
    }
    const char = String.fromCodePoint(first_code_point);
    const typed = aliases?.[char] ?? char;
    curr_input_length++;

    const from = checkpoint_for(ctx, checkpoints, typed.codePointAt(0)!);
    const { in_pos, out_pos } = from;
    // Unlike Rust (which keeps one full `curr_input` string and indexes at `start.in_pos`), JS
    // slices off the settled prefix into `settled_input` so `transliterate_typing` always runs on
    // a tiny 1-2 token `curr_input`. Because `start === 0` in `curr_input` may now actually be
    // mid-word, we remember whether the char right before `in_pos` was a word char (`starts_in_word`)
    // so `is_om_only_at_word_start` still behaves identically.
    if (in_pos > 0) {
      ctx.starts_in_word = endsInWord(curr_input, in_pos);
      settled_input += curr_input.substring(0, in_pos);
    }
    curr_input = curr_input.substring(in_pos) + typed;
    const context_length = transliterate_typing(ctx, curr_input, from, checkpoints);
    const { units, at: length } = output;

    // calculate the diff (the output before `out_pos` is settled)
    const prev_length = curr_output.length - out_pos;
    const min_length = length < prev_length ? length : prev_length;
    let common_index = 0;
    while (
      common_index < min_length &&
      units[common_index] === curr_output.charCodeAt(out_pos + common_index)
    )
      common_index++;
    // do not split a surrogate pair: if only its high surrogate is common, it is replaced as well
    if (common_index > 0 && isHighSurrogate(units[common_index - 1])) common_index--;
    const diff_add_text = output_text(common_index);
    const to_delete_chars_count = prev_length - common_index;

    if (context_length > 0) {
      curr_output = common_index === 0 ? diff_add_text : output_text();
      curr_context_length = context_length;
      if (curr_input_length >= next_trim_length) commitContextStart();
    } else {
      const starts_in_word = endsInWord(curr_input, curr_input.length);
      clearContext();
      context_starts_in_word = ctx.starts_in_word = starts_in_word;
    }

    last_time_ms = curr_time_ms;
    return {
      to_delete_chars_count,
      diff_add_text,
      context_length
    };
  }

  return {
    /**
     * An already resolved promise: the context is ready as soon as it is created.
     * @deprecated Not needed, `takeKeyInput` can be called right away. Kept so that code written
     * for 1.x (`await ctx.ready`) and for the N-API context of `lipilekhika/node`, which still
     * loads its native binding asynchronously, keeps working.
     */
    ready: READY,
    clearContext,
    takeKeyInput,
    /** @throws TypeError if the value is not a boolean */
    updateUseNativeNumerals: (useNativeNumerals: boolean) => {
      checkBooleanOption('useNativeNumerals', useNativeNumerals, false);
      if (ctx.use_native_numerals !== useNativeNumerals) restartContext();
      ctx.use_native_numerals = useNativeNumerals;
    },
    /** @throws TypeError if the value is not a boolean */
    updateIncludeInherentVowel: (includeInherentVowel: boolean) => {
      checkBooleanOption('includeInherentVowel', includeInherentVowel, false);
      if (ctx.include_inherent_vowel !== includeInherentVowel) restartContext();
      ctx.include_inherent_vowel = includeInherentVowel;
    },
    getUseNativeNumerals: () => ctx.use_native_numerals,
    getIncludeInherentVowel: () => ctx.include_inherent_vowel,
    getNormalizedScript: () => normalized_typing_lang
  };
}

type TypingContext = ReturnType<typeof createTypingContext>;
type TextInputElement = HTMLInputElement | HTMLTextAreaElement;

/** `value` if it is an instance of the global class `name` (there is none without a DOM) */
function instanceOf<T>(value: unknown, name: string): T | null {
  const global_class = (globalThis as Record<string, unknown>)[name];
  return typeof global_class === 'function' && value instanceof global_class ? (value as T) : null;
}

/** The parts of an event that are used, `{}` if it is not an object. A React event has the event
 * of the browser as its `nativeEvent`. */
const eventFields = (event: unknown) =>
  (typeof event === 'object' && event !== null ? event : {}) as {
    currentTarget?: unknown;
    target?: unknown;
    nativeEvent?: { target?: unknown };
  };

function inputElementFromTypingEvent(event: unknown): TextInputElement | null {
  const { currentTarget, nativeEvent, target } = eventFields(event);
  for (const element of [currentTarget, nativeEvent?.target, target]) {
    const input =
      instanceOf<TextInputElement>(element, 'HTMLInputElement') ??
      instanceOf<TextInputElement>(element, 'HTMLTextAreaElement');
    if (input) return input;
  }
  return null;
}

/** The event of the browser: the event itself, or the one of a React event */
const nativeEventOf = <T>(event: unknown, name: string): T | null =>
  instanceOf<T>(event, name) ?? instanceOf<T>(eventFields(event).nativeEvent, name);

type BeforeInputEventLike = Pick<
  InputEvent,
  'data' | 'inputType' | 'isComposing' | 'preventDefault' | 'type'
>;

function isBeforeInputEventLike(value: unknown): value is BeforeInputEventLike {
  if (!value || typeof value !== 'object') return false;
  const o = value as { data?: unknown; inputType?: unknown; type?: unknown };
  return (
    typeof o.data === 'string' ||
    o.inputType === 'insertText' ||
    o.type === 'beforeinput' ||
    o.type === 'textInput'
  );
}

function beforeInputEventFromTypingEvent(event: unknown): BeforeInputEventLike | null {
  const { nativeEvent } = eventFields(event);
  return (
    nativeEventOf<InputEvent>(event, 'InputEvent') ??
    // React polyfills `onBeforeInput`, so the synthetic wrapper can expose the
    // useful `data`/`type`/`preventDefault` fields even when `nativeEvent` is not
    // a real `InputEvent`.
    [event, nativeEvent].find(isBeforeInputEventLike) ??
    null
  );
}

/**
 * Where the last transliterated key left the element. The typing context holds the text just
 * before the caret, so it is only valid while the caret and the text are still where it left them.
 * A mouse click, a touch, undo, an autocorrect or the app changing the value do not always come
 * with an event we can clear on, so before every key this is compared with the element instead.
 */
type TypingAnchor = {
  element: object;
  value: string;
  caret: number;
};
const typing_anchors = new WeakMap<object, TypingAnchor>();

/** Clears the context and forgets where it was left */
function resetTypingContext(typingContext: TypingContext) {
  typing_anchors.delete(typingContext);
  typingContext.clearContext();
}

/** Starts a new context if the text or the caret is not where the last key left it */
function checkTypingAnchor(
  typingContext: TypingContext,
  element: TextInputElement,
  value: string,
  caret: number
) {
  const anchor = typing_anchors.get(typingContext);
  if (anchor?.element !== element || anchor.caret !== caret || anchor.value !== value)
    resetTypingContext(typingContext);
}

/**
 * Types a key at `start`: what it gives replaces the end of the text of the context, before
 * `start`, and the text up to `end` (the key itself, if the browser has inserted it).
 * @returns `false` if there is no room for it (`maxlength`): like in the browser it is dropped
 */
function typeKey(
  typingContext: TypingContext,
  element: TextInputElement,
  key: string,
  start: number,
  end: number
): boolean {
  const { diff_add_text, to_delete_chars_count } = typingContext.takeKeyInput(key);
  const replaceStart = Math.max(0, start - to_delete_chars_count);
  if (!fitsMaxLength(element, replaceStart, end, diff_add_text)) {
    if (start !== end) element.setRangeText('', start, end, 'end');
    // The context has already taken the key, so it no longer matches the text.
    resetTypingContext(typingContext);
    return false;
  }
  element.setRangeText(diff_add_text, replaceStart, end, 'end');
  typing_anchors.set(typingContext, {
    element,
    value: element.value,
    caret: element.selectionStart ?? element.value.length
  });
  return true;
}

/**
 * `input` types like `email` and `number` have no selection API: `selectionStart` is `null` and
 * `setRangeText` throws. Keys typed into them are left to the browser.
 */
function hasSelectionApi(element: TextInputElement) {
  return element.selectionStart !== null && element.selectionEnd !== null;
}

/**
 * Whether replacing `[start, end)` with `text` respects the element's `maxlength` (in UTF-16 code
 * units). The browser does not let typing grow the text past it, but `setRangeText` does not check
 * it. Edits which do not make the text longer are always allowed, like in the browser.
 */
function fitsMaxLength(element: TextInputElement, start: number, end: number, text: string) {
  const maxLength = element.maxLength;
  if (typeof maxLength !== 'number' || maxLength < 0) return true;
  const newLength = element.value.length - (end - start) + text.length;
  return newLength <= maxLength || newLength <= element.value.length;
}

/**
 * @deprecated This function is deprecated.
 * Prefer using `handleTypingBeforeInputEvent` instead, which handles transliteration typing via the native `beforeinput` event in both React and Svelte.
 *
 * Handles input events for transliteration typing in `input` and `textarea` elements.
 *
 * Use this function with **React** only if the `onbeforeinput` approach does not work.
 *
 * @param typingContext - The typing context created for the element
 * @param event - Input Event
 * @param onValueChange - Optional callback function invoked when the value changes
 * @param enabled_ - Optional flag to enable/disable transliteration (defaults to true)
 */
export function handleTypingInputEvent(
  typingContext: TypingContext,
  event: unknown,
  onValueChange?: (updatedValue: string) => void,
  enabled_?: boolean
): void {
  const enabled = enabled_ ?? true;
  if (!enabled) {
    // the text typed now is not part of the context
    resetTypingContext(typingContext);
    onValueChange?.(inputElementFromTypingEvent(event)?.value ?? '');
    return;
  }

  const nativeEvent = nativeEventOf<InputEvent>(event, 'InputEvent');
  const inputElement = inputElementFromTypingEvent(event);

  if (!nativeEvent || !inputElement) return;

  // Don’t interfere with IME/composition; this breaks mobile/IME typing.
  if (nativeEvent.isComposing) return;

  const inputData: unknown = nativeEvent.data;
  const { selectionStart: caret, value } = inputElement;
  if (
    // Only handle actual single-character insertions.
    // For deletes/paste/etc, let the browser handle it and clear context.
    nativeEvent.inputType !== 'insertText' ||
    typeof inputData !== 'string' ||
    inputData.length !== 1 ||
    !hasSelectionApi(inputElement) ||
    caret === null ||
    // If there is a selection, we don’t have a clean incremental diff story yet.
    // Let the browser replace the selection and reset the typing context.
    caret !== inputElement.selectionEnd
  ) {
    onValueChange?.(value);
    resetTypingContext(typingContext);
    return;
  }

  // The browser has already inserted `inputData` at the caret: the context is only still valid
  // if that is the only change since the last key.
  const start = caret - inputData.length;
  checkTypingAnchor(typingContext, inputElement, value.slice(0, start) + value.slice(caret), start);

  // Extra step required in React for controlled inputs: first acknowledge the browser's edit.
  if (eventFields(event).nativeEvent !== undefined) onValueChange?.(value);

  typeKey(typingContext, inputElement, inputData, start, caret);
  onValueChange?.(inputElement.value);
}

/**
 * Handles `beforeinput` events for transliteration typing in `input` and `textarea` elements.
 *
 * @param typingContext - The typing context created for the element
 * @param event - BeforeInput event (native or React synthetic)
 * @param onValueChange - Optional callback function invoked when the value changes
 * @param enabled_ - Optional flag to enable/disable transliteration (defaults to true)
 */
export function handleTypingBeforeInputEvent(
  typingContext: TypingContext,
  event: unknown,
  onValueChange?: (updatedValue: string) => void,
  enabled_?: boolean
): void {
  /*
   * This is the recommended browser-native approach:
   * - Use `beforeinput` to "suppress" the default insertion via `preventDefault()`
   * - Apply the transliteration diff using the native `setRangeText` API
   *
   * For non-character events (backspace/delete/paste/etc), do NOT prevent default here: the
   * browser makes the edit, and the next key starts a new context.
   *
   * */
  const enabled = enabled_ ?? true;
  if (!enabled) {
    // the text typed now is not part of the context
    resetTypingContext(typingContext);
    return;
  }

  const beforeInputEvent = beforeInputEventFromTypingEvent(event);
  const inputElement = inputElementFromTypingEvent(event);

  if (!beforeInputEvent || !inputElement) return;

  // Don’t interfere with IME/composition; this breaks mobile/IME typing.
  if (beforeInputEvent.isComposing) return;

  // Only handle typed text. Let the browser do everything else (deletes, undo, paste, drop,
  // autocorrect...) and start a new context, as the text before the caret changes.
  // A native `beforeinput` always has an `inputType`. React's synthetic `onBeforeInput`
  // (polyfilled with `textInput`) has none, it only reports the `type`.
  const isTypedText = beforeInputEvent.inputType
    ? beforeInputEvent.inputType === 'insertText'
    : beforeInputEvent.type === 'beforeinput' || beforeInputEvent.type === 'textInput';
  const inputData: unknown = beforeInputEvent.data;
  if (
    !isTypedText ||
    // Only intercept real single-character typing.
    // In some environments (notably React), paste can surface as a `textInput` event
    // with multi-character `data`. Preventing default in that case breaks Ctrl+V.
    typeof inputData !== 'string' ||
    inputData.length !== 1 ||
    !hasSelectionApi(inputElement)
  ) {
    resetTypingContext(typingContext);
    return;
  }

  // Suppress the default browser insertion.
  beforeInputEvent.preventDefault?.();

  // Typing over a selection: remove it like the browser would, the key is then typed at its start
  // in a new context (the text before the caret is not what the context holds).
  const { selectionStart, selectionEnd } = inputElement;
  const removedSelection = selectionStart !== selectionEnd;
  if (removedSelection) {
    inputElement.setRangeText('', selectionStart!, selectionEnd!, 'end');
    resetTypingContext(typingContext);
  }

  const caret = inputElement.selectionStart ?? 0;
  checkTypingAnchor(typingContext, inputElement, inputElement.value, caret);
  if (typeKey(typingContext, inputElement, inputData, caret, caret) || removedSelection)
    onValueChange?.(inputElement.value);
}

const CONTEXT_CLEAR_KEYS =
  /^(Backspace|Delete|Enter|Tab|Escape|Arrow(Left|Right|Up|Down)|Home|End|Page(Up|Down))$/;

/**
 * Checks if the keydown event should clear the typing context
 * @param e - The keydown event
 * @param ctx - The typing context
 * @returns True if the keydown event should clear the typing context, false otherwise
 */
export function clearTypingContextOnKeyDown(event: unknown, ctx: TypingContext) {
  const e = nativeEventOf<KeyboardEvent>(event, 'KeyboardEvent');
  // Mobile virtual keyboards and IME/composition frequently report keys like
  // "Unidentified"/"Process". Clearing context here breaks typing on Android/iOS.
  if (!e || e.isComposing) return false;
  // Also with Ctrl/Alt/Meta: these still move the caret (word or line jumps) or delete text.
  // Other shortcut chords (copy, select all...) are not in the list and keep the context.
  const clears = CONTEXT_CLEAR_KEYS.test(e.key);
  if (clears) ctx.clearContext();
  return clears;
}

type ListType = 'svara' | 'vyanjana' | 'anya' | 'mAtrA';

const LIST_TYPES: Record<number, ListType> = {
  [LIST_KIND_NONE]: 'anya',
  [LIST_KIND_ANYA]: 'anya',
  [LIST_KIND_VYANJANA]: 'vyanjana',
  [LIST_KIND_MATRA]: 'mAtrA',
  [LIST_KIND_SVARA]: 'svara'
};

/**
 * Functions to get the krama array for a script.
 *
 * It can be used to compare the krama array of two scripts.
 * Especially useful for brahmic scripts, as they have a direct correlation
 *
 * @returns The krama array with corresponding type for the script
 */
export function getScriptKramaData(script: ScriptLangType): [text: string, type: ListType][] {
  const { krama_texts, krama_kinds } = getScriptData(normalizeScriptOrThrow(script));
  return krama_texts.map((text, i) => [text, LIST_TYPES[krama_kinds[i]]]);
}

/**
 * Returns every text a script reads when converting from it, in the order of its script data:
 * the main text of each character and its other spellings (`R^i` beside `RRi` in ITRANS, `x`
 * for क्ष). The texts which are only a step towards a longer one are included too (`O` of
 * ITRANS, on the way to `OM`), so to get the other spellings of a text keep the ones which
 * convert to the same text as it.
 * @param script - The script to get the texts for
 * @returns The texts the script reads
 */
export function getScriptInputTexts(script: ScriptLangType): string[] {
  const { map } = getScriptData(normalizeScriptOrThrow(script));
  return map.texts.filter((text, i) => text !== '' && is_fully_read(map, i));
}

/**
 * Returns the typing data map for a script.
 * @param script - The script to get the typing data map for
 * @returns The typing data map for the script
 */
export function getScriptTypingDataMap(script: ScriptLangType) {
  const script_data = getScriptData(normalizeScriptOrThrow(script));
  const typing_map = typing_map_of(script_data);
  type Item = [text: string, type: ListType, mappings: string[]];
  const common: Item[] = script_data.krama_texts.map((text, i) => [
    text,
    LIST_TYPES[script_data.krama_kinds[i]],
    []
  ]);
  const script_specific: Item[] = typing_map.custom_chars.map(([text, , kind]) => [
    text,
    LIST_TYPES[kind],
    []
  ]);
  const multi_krama_keys: Item[] = [];

  typing_map.texts.forEach((key, i) => {
    const krama = typing_map.kramas[i];
    const custom_back_ref = typing_map.custom_back_ref[i];
    if (key === '') return;
    if (custom_back_ref >= 0) {
      script_specific[custom_back_ref][2].push(key);
    } else if (krama.length === 1) {
      // (one without a krama of its own is a prefix of longer keys which is a character too: `sh` ->
      // श, the start of `shh`)
      common[krama[0]]?.[2].push(key);
    } else if (typing_map.next_cps[i] === null && is_fully_read(typing_map, i)) {
      // A key of several krama (`x` -> क्ष). An intermediate typing state (`AU` of `AUM`) is
      // not a key of its own
      const text = krama.map((k) => script_data.krama_texts[k]).join('');
      const last_kind = script_data.krama_kinds[krama[krama.length - 1]];
      multi_krama_keys.push([text, LIST_TYPES[last_kind], [key]]);
    }
  });
  // the keys which are not in the typing map at all (`m` -> म), read by their code point
  for (const [text, krama_index] of getScriptData('Normal').krama_by_text)
    if (!typing_map.by_text.has(text) && single_code_point(text) !== -1)
      common[krama_index][2].push(text);

  /** The items with the same text (and type) as one. A key whose character this script lacks falls
   * back to an empty text (`.a1` to the a1 mAtrA, which is the empty a mAtrA in Devanagari),
   * nothing to show for it. The context clearing `q` has no text either. */
  const mergeItems = (items: Item[]) => {
    const merged = new Map<string, Item>();
    for (const [text, type, mappings] of items) {
      const id = `${text}\u0000${type}`;
      const previous = merged.get(id)?.[2] ?? [];
      merged.set(id, [text, type, [...new Set([...previous, ...mappings])]]);
    }
    return [...merged.values()].filter(([text, , mappings]) => text !== '' && mappings.length > 0);
  };
  return {
    common_krama_map: mergeItems([...common, ...multi_krama_keys]),
    /** Contains mappings for script specific characters.
     * Duplicate key mappings are handled in the common_krama_map.
     */
    script_specific_krama_map: mergeItems(script_specific)
  };
}
