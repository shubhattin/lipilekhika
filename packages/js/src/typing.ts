import { normalizeScriptOrThrow } from './utils/errors';
import {
  COMPACT_FLAG_HAS_NEXT,
  LIST_KIND_MATRA,
  LIST_KIND_SVARA,
  LIST_KIND_VYANJANA,
  ensureTypingLookups,
  ensureTypingMapLoaded,
  getScriptData
} from './utils/get_script_data';
import {
  resolve_transliteration_rules,
  transliterate_text_core
} from './transliteration/transliterate';
import {
  new_checkpoint,
  transliterate_typing_fast,
  typing_context_length
} from './transliteration/fast_paths';
import { is_om_only_at_word_start } from './transliteration/context';
import { load_out, out, out_text } from './transliteration/output_buffer';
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
 * (see `TypingCheckpoint`), an option change all of it. The context is cleared at a space or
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
const nowMs = () => globalThis.performance?.now() ?? Date.now();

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
  let use_native_numerals = resolved_options.use_native_numerals;
  let include_inherent_vowel = resolved_options.include_inherent_vowel;

  /** The input of the context which the next key does not change (kept for a change of the options
   * and `commitContextStart`) */
  let settled_input = '';
  /** The rest of it, from the checkpoint on (mostly the last token), and the output of the rest */
  let curr_input = '';
  let curr_output = '';
  let checkpoint = new_checkpoint();

  /** length of the whole input in code points (keys) */
  let curr_input_length = 0;
  let curr_context_length = 0;
  /** `curr_input_length` at which `commitContextStart` is tried next */
  let next_trim_length = CONTEXT_TRIM_LENGTH;

  const auto_context_clear_time_ms = resolved_options.auto_context_clear_time_ms;
  /** `nowMs()` of the last key: a monotonic clock, like `Instant` in the Rust context */
  let last_time_ms: number | null = null;

  // The script data, the typing map, the rules and the lookup tables are prepared here, once, so
  // that every key is only the transliteration of the context.
  const from_script_data = getScriptData('Normal');
  const to_script_data = getScriptData(normalized_typing_lang);
  ensureTypingMapLoaded(to_script_data);
  const { trans_options, custom_rules } = resolve_transliteration_rules(
    from_script_data,
    to_script_data
  );
  const om_only_at_word_start = is_om_only_at_word_start(from_script_data, to_script_data);
  /** (`Normal` has no typing map, it takes the generic path) */
  const use_fast_path = custom_rules.length === 0 && normalized_typing_lang !== 'Normal';
  if (use_fast_path) ensureTypingLookups(to_script_data, from_script_data);
  const is_tamil_extended = normalized_typing_lang === 'Tamil-Extended';

  /** Cleares all internal states and contexts */
  function clearContext() {
    last_time_ms = null;
    settled_input = '';
    curr_input = '';
    curr_output = '';
    checkpoint = new_checkpoint();
    curr_input_length = 0;
    curr_context_length = 0;
    next_trim_length = CONTEXT_TRIM_LENGTH;
  }

  /**
   * @param at_text_end the input is at the end of the typed text. Else (the head of a long
   * context, see `commitContextStart`) the inherent vowel option does not apply, it is only for
   * the last vyanjana of the text (`kkk` is क्क्क, its head `kk` on its own would be क्क)
   */
  const transliterateInput = (input: string, at_text_end = true) =>
    transliterate_text_core(
      input,
      'Normal',
      normalized_typing_lang,
      from_script_data,
      to_script_data,
      trans_options,
      custom_rules,
      {
        typing_mode: true,
        useNativeNumerals: use_native_numerals,
        includeInherentVowel: include_inherent_vowel && at_text_end
      }
    );

  /** Goes back to the start of the context: the next key transliterates all of the input again.
   * (Called before an option is changed.) */
  function resetCheckpoint() {
    if (settled_input !== '') {
      curr_input = settled_input + curr_input;
      settled_input = '';
      // the output of the settled input was not kept, this is what was typed so far
      curr_output = transliterateInput(curr_input).output;
    }
    checkpoint = new_checkpoint();
  }

  /**
   * Commits the start of a long context, so that a long run of letters does not make each key
   * slower (quadratic time). The input is split into a head and the last `CONTEXT_KEEP_LENGTH`
   * of it, the split is only used when it does not change anything: the head and the tail
   * transliterated on their own give the current output, and the tail keeps the whole context.
   * The head's output is then final, the context continues with the tail.
   */
  function commitContextStart() {
    resetCheckpoint();
    // start of the last `CONTEXT_KEEP_LENGTH` code points, each try moves one code point back
    let split = curr_input.length;
    for (let i = 0; i < CONTEXT_KEEP_LENGTH; i++) split = prevCodePointIndex(curr_input, split);
    for (
      let tries = 0;
      tries < CONTEXT_TRIM_TRIES && split > 0;
      tries++, split = prevCodePointIndex(curr_input, split)
    ) {
      const tail_input = curr_input.substring(split);
      const tail = transliterateInput(tail_input);
      if (
        tail.output === '' ||
        tail.context_length !== curr_context_length ||
        !curr_output.endsWith(tail.output)
      )
        continue;
      const head = transliterateInput(curr_input.substring(0, split), false);
      if (head.output.length + tail.output.length !== curr_output.length) continue;
      if (!curr_output.startsWith(head.output)) continue;
      curr_input = tail_input;
      curr_input_length = CONTEXT_KEEP_LENGTH + tries;
      curr_output = tail.output;
      next_trim_length = CONTEXT_TRIM_LENGTH;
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
    const curr_time_ms = nowMs();
    // in whole milliseconds, like the Rust context (`Duration::as_millis`)
    if (
      last_time_ms !== null &&
      Math.floor(curr_time_ms - last_time_ms) > auto_context_clear_time_ms
    ) {
      clearContext();
    }
    if (is_tamil_extended) {
      // the typing aliases of the Vedic svaras (`applyTypingInputAliases`), a key at a time
      if (first_code_point === 0x27)
        first_code_point = 0x2191; // ' -> ↑
      else if (first_code_point === 0x5f) first_code_point = 0x2193; // _ -> ↓
    }
    curr_input += String.fromCodePoint(first_code_point);
    curr_input_length++;
    const prev_output = curr_output;

    /** the output is in `out[0..length]` */
    let length: number;
    let context_length: number;
    if (use_fast_path) {
      length = transliterate_typing_fast(
        curr_input,
        checkpoint,
        from_script_data,
        to_script_data,
        use_native_numerals,
        include_inherent_vowel,
        om_only_at_word_start
      );
      context_length = typing_context_length();
    } else {
      const result = transliterateInput(curr_input);
      length = load_out(result.output);
      context_length = result.context_length;
    }

    // calculate the diff (the settled output before it is the same)
    const min_length = length < prev_output.length ? length : prev_output.length;
    let common_index = 0;
    while (common_index < min_length && out[common_index] === prev_output.charCodeAt(common_index))
      common_index++;
    // do not split a surrogate pair: if only its high surrogate is common, it is replaced as well
    if (common_index > 0 && isHighSurrogate(out[common_index - 1])) common_index--;
    const diff_add_text = out_text(common_index, length);
    const to_delete_chars_count = prev_output.length - common_index;

    if (context_length > 0) {
      const { in_pos, out_pos } = checkpoint;
      if (in_pos > 0) {
        settled_input += curr_input.substring(0, in_pos);
        curr_input = curr_input.substring(in_pos);
      }
      curr_output = out_pos === common_index ? diff_add_text : out_text(out_pos, length);
      curr_context_length = context_length;
      if (curr_input_length >= next_trim_length) commitContextStart();
    } else {
      clearContext();
    }

    last_time_ms = curr_time_ms;
    return {
      /** These number of characters need to be deleted from the current "app" input state */
      to_delete_chars_count,
      /** These characters need to be added to the current "app" input state */
      diff_add_text,
      /** Remaining internal context length (0 means context was cleared) */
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
      if (use_native_numerals !== useNativeNumerals) resetCheckpoint();
      use_native_numerals = useNativeNumerals;
    },
    /** @throws TypeError if the value is not a boolean */
    updateIncludeInherentVowel: (includeInherentVowel: boolean) => {
      checkBooleanOption('includeInherentVowel', includeInherentVowel, false);
      if (include_inherent_vowel !== includeInherentVowel) resetCheckpoint();
      include_inherent_vowel = includeInherentVowel;
    },
    getUseNativeNumerals: () => use_native_numerals,
    getIncludeInherentVowel: () => include_inherent_vowel,
    getNormalizedScript: () => normalized_typing_lang
  };
}

function isTextInputElement(value: unknown): value is HTMLInputElement | HTMLTextAreaElement {
  return (
    (typeof HTMLInputElement !== 'undefined' && value instanceof HTMLInputElement) ||
    (typeof HTMLTextAreaElement !== 'undefined' && value instanceof HTMLTextAreaElement)
  );
}

function inputElementFromTypingEvent(
  event: unknown
): HTMLInputElement | HTMLTextAreaElement | null {
  if (!event || typeof event !== 'object') return null;
  const o = event as {
    currentTarget?: unknown;
    target?: unknown;
    nativeEvent?: { target?: unknown };
  };
  const fromCurrent = o.currentTarget;
  if (isTextInputElement(fromCurrent)) {
    return fromCurrent;
  }
  const fromNativeTarget = o.nativeEvent?.target;
  if (isTextInputElement(fromNativeTarget)) {
    return fromNativeTarget;
  }
  const fromTarget = o.target;
  if (isTextInputElement(fromTarget)) {
    return fromTarget;
  }
  return null;
}

function inputEventFromTypingEvent(event: unknown): InputEvent | null {
  if (typeof InputEvent !== 'undefined' && event instanceof InputEvent) return event;
  if (!event || typeof event !== 'object' || !('nativeEvent' in event)) return null;
  const n = (event as { nativeEvent: unknown }).nativeEvent;
  return typeof InputEvent !== 'undefined' && n instanceof InputEvent ? n : null;
}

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
  if (typeof InputEvent !== 'undefined' && event instanceof InputEvent) return event;
  if (!event || typeof event !== 'object') return null;

  const o = event as { nativeEvent?: unknown };
  const nativeEvent = o.nativeEvent;
  if (typeof InputEvent !== 'undefined' && nativeEvent instanceof InputEvent) {
    return nativeEvent;
  }

  // React polyfills `onBeforeInput`, so the synthetic wrapper can expose the
  // useful `data`/`type`/`preventDefault` fields even when `nativeEvent` is not
  // a real `InputEvent`.
  if (isBeforeInputEventLike(event)) {
    return event;
  }
  if (isBeforeInputEventLike(nativeEvent)) {
    return nativeEvent;
  }
  return null;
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

function setTypingAnchor(typingContext: object, element: HTMLInputElement | HTMLTextAreaElement) {
  typing_anchors.set(typingContext, {
    element,
    value: element.value,
    caret: element.selectionStart ?? element.value.length
  });
}

/** Clears the context and forgets where it was left */
function resetTypingContext(typingContext: ReturnType<typeof createTypingContext>) {
  typing_anchors.delete(typingContext);
  typingContext.clearContext();
}

/**
 * `input` types like `email` and `number` have no selection API: `selectionStart` is `null` and
 * `setRangeText` throws. Keys typed into them are left to the browser.
 */
function hasSelectionApi(element: HTMLInputElement | HTMLTextAreaElement) {
  return element.selectionStart !== null && element.selectionEnd !== null;
}

/**
 * Whether replacing `[start, end)` with `text` respects the element's `maxlength` (in UTF-16 code
 * units). The browser does not let typing grow the text past it, but `setRangeText` does not check
 * it. Edits which do not make the text longer are always allowed, like in the browser.
 */
function fitsMaxLength(
  element: HTMLInputElement | HTMLTextAreaElement,
  start: number,
  end: number,
  text: string
) {
  const maxLength = element.maxLength;
  if (typeof maxLength !== 'number' || maxLength < 0) return true;
  const newLength = element.value.length - (end - start) + text.length;
  return newLength <= maxLength || newLength <= element.value.length;
}

function keyboardEventFromTypingEvent(event: unknown): KeyboardEvent | null {
  if (typeof KeyboardEvent !== 'undefined' && event instanceof KeyboardEvent) return event;
  if (!event || typeof event !== 'object' || !('nativeEvent' in event)) return null;
  const n = (event as { nativeEvent: unknown }).nativeEvent;
  return typeof KeyboardEvent !== 'undefined' && n instanceof KeyboardEvent ? n : null;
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
  typingContext: ReturnType<typeof createTypingContext>,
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

  const nativeEvent = inputEventFromTypingEvent(event);
  const isReactSyntheticEvent =
    typeof event === 'object' && event !== null && 'nativeEvent' in event;
  const inputElement = inputElementFromTypingEvent(event);

  if (!nativeEvent || !inputElement) return;

  // Don’t interfere with IME/composition; this breaks mobile/IME typing.
  if (nativeEvent.isComposing) return;

  // Only handle actual single-character insertions.
  // For deletes/paste/etc, let the browser handle it and clear context.
  if (nativeEvent.inputType !== 'insertText') {
    onValueChange?.(inputElement.value);
    resetTypingContext(typingContext);
    return;
  }

  const inputData: unknown = nativeEvent.data;
  if (typeof inputData !== 'string' || inputData.length !== 1) {
    onValueChange?.(inputElement.value);
    resetTypingContext(typingContext);
    return;
  }

  if (!hasSelectionApi(inputElement)) {
    onValueChange?.(inputElement.value);
    resetTypingContext(typingContext);
    return;
  }

  // If there is a selection, we don’t have a clean incremental diff story yet.
  // Let the browser replace the selection and reset the typing context.
  const selectionStart = inputElement.selectionStart ?? 0;
  const selectionEnd = inputElement.selectionEnd ?? selectionStart;
  if (selectionStart !== selectionEnd) {
    onValueChange?.(inputElement.value);
    resetTypingContext(typingContext);
    return;
  }

  // The browser has already inserted `inputData` at the caret: the context is only still valid
  // if that is the only change since the last key.
  const value = inputElement.value;
  const anchor = typing_anchors.get(typingContext);
  const anchorCaret = selectionStart - inputData.length;
  if (
    !anchor ||
    anchor.element !== inputElement ||
    anchor.caret !== anchorCaret ||
    anchor.value !== value.slice(0, anchorCaret) + value.slice(selectionStart)
  ) {
    resetTypingContext(typingContext);
  }

  if (isReactSyntheticEvent && onValueChange) {
    // Extra step required in React for controlled inputs: first acknowledge the browser's edit.
    onValueChange(inputElement.value);
  }

  const { diff_add_text, to_delete_chars_count } = typingContext.takeKeyInput(inputData);

  // In the `input` event, the browser has already inserted `inputData` at the caret.
  // Replace: [ ... (previous context) + inserted raw char ] with transliterated diff.
  const replaceEnd = selectionStart;
  const replaceStart = Math.max(0, replaceEnd - to_delete_chars_count - inputData.length);
  if (!fitsMaxLength(inputElement, replaceStart, replaceEnd, diff_add_text)) {
    // Like the browser at `maxlength`, drop the key: remove the raw character it inserted. The
    // context has already taken the key, so it no longer matches the text.
    inputElement.setRangeText('', replaceEnd - inputData.length, replaceEnd, 'end');
    resetTypingContext(typingContext);
    onValueChange?.(inputElement.value);
    return;
  }
  inputElement.setRangeText(diff_add_text, replaceStart, replaceEnd, 'end');
  setTypingAnchor(typingContext, inputElement);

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
  typingContext: ReturnType<typeof createTypingContext>,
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
  if (!isTypedText) {
    resetTypingContext(typingContext);
    return;
  }
  const inputData: unknown = beforeInputEvent.data;
  if (typeof inputData !== 'string' || inputData.length === 0) {
    resetTypingContext(typingContext);
    return;
  }

  // Only intercept real single-character typing.
  // In some environments (notably React), paste can surface as a `textInput` event
  // with multi-character `data`. Preventing default in that case breaks Ctrl+V.
  if (inputData.length !== 1) {
    resetTypingContext(typingContext);
    return;
  }

  if (!hasSelectionApi(inputElement)) {
    resetTypingContext(typingContext);
    return;
  }

  // Suppress the default browser insertion.
  beforeInputEvent.preventDefault?.();

  // Typing over a selection: remove it like the browser would, the key is then typed at its start
  // in a new context (the text before the caret is not what the context holds).
  const { selectionStart: selStart, selectionEnd: selEnd } = inputElement;
  const removedSelection = selStart !== null && selEnd !== null && selStart !== selEnd;
  if (removedSelection) {
    inputElement.setRangeText('', selStart, selEnd, 'end');
    resetTypingContext(typingContext);
  }

  const selectionStart = inputElement.selectionStart ?? 0;
  const anchor = typing_anchors.get(typingContext);
  if (
    !anchor ||
    anchor.element !== inputElement ||
    anchor.caret !== selectionStart ||
    anchor.value !== inputElement.value
  ) {
    resetTypingContext(typingContext);
  }

  const { diff_add_text, to_delete_chars_count } = typingContext.takeKeyInput(inputData);

  // Replace the "context" immediately before the caret with the transliterated diff.
  const replaceStart = Math.max(0, selectionStart - to_delete_chars_count);
  if (!fitsMaxLength(inputElement, replaceStart, selectionStart, diff_add_text)) {
    // Like the browser at `maxlength`, drop the key. The context has already taken it, so it no
    // longer matches the text.
    resetTypingContext(typingContext);
    if (removedSelection) onValueChange?.(inputElement.value);
    return;
  }
  inputElement.setRangeText(diff_add_text, replaceStart, selectionStart, 'end');
  setTypingAnchor(typingContext, inputElement);

  onValueChange?.(inputElement.value);
}

const CONTEXT_CLEAR_KEYS = new Set([
  'Backspace',
  'Delete',
  'Enter',
  'Tab',
  'Escape',
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'ArrowDown',
  'Home',
  'End',
  'PageUp',
  'PageDown'
]);

/**
 * Checks if the keydown event should clear the typing context
 * @param e - The keydown event
 * @param ctx - The typing context
 * @returns True if the keydown event should clear the typing context, false otherwise
 */
export function clearTypingContextOnKeyDown(
  event: unknown,
  ctx: ReturnType<typeof createTypingContext>
) {
  const e = keyboardEventFromTypingEvent(event);
  if (e) {
    // Mobile virtual keyboards and IME/composition frequently report keys like
    // "Unidentified"/"Process". Clearing context here breaks typing on Android/iOS.
    if (e.isComposing) return false;

    const key = e.key;
    if (!key) return false;

    if (key === 'Unidentified' || key === 'Process' || key === 'Dead') return false;

    // Also with Ctrl/Alt/Meta: these still move the caret (word or line jumps) or delete text.
    // Other shortcut chords (copy, select all...) are not in the list and keep the context.
    if (CONTEXT_CLEAR_KEYS.has(key)) {
      ctx.clearContext();
      return true;
    }
  }
  return false;
}

type ListType = 'svara' | 'vyanjana' | 'anya' | 'mAtrA';

const listTypeFromKind = (kind: number | undefined): ListType => {
  switch (kind) {
    case LIST_KIND_VYANJANA:
      return 'vyanjana';
    case LIST_KIND_MATRA:
      return 'mAtrA';
    case LIST_KIND_SVARA:
      return 'svara';
    default:
      return 'anya';
  }
};

/**
 * Functions to get the krama array for a script.
 *
 * It can be used to compare the krama array of two scripts.
 * Especially useful for brahmic scripts, as they have a direct correlation
 *
 * @returns The krama array with corresponding type for the script
 */
export function getScriptKramaData(script: ScriptLangType) {
  const normalized_typing_lang = normalizeScriptOrThrow(script);
  const script_data = getScriptData(normalized_typing_lang);
  const data: [text: string, type: ListType][] = script_data.krama_texts.map((text, i) => [
    text,
    listTypeFromKind(script_data.krama_kinds[i])
  ]);
  return data;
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
  const normalized_typing_lang = normalizeScriptOrThrow(script);
  const script_data = getScriptData(normalized_typing_lang);
  const out: string[] = [];
  const trie = script_data.compact_map;
  for (let i = 0; i < trie.texts.length; i++) {
    const text = trie.texts[i];
    const krama = trie.kramas[i];
    if (text && krama && krama.length > 0 && krama.every((k) => k >= 0)) {
      out.push(text);
    }
  }
  return out;
}

/**
 * Returns the typing data map for a script.
 * @param script - The script to get the typing data map for
 * @returns The typing data map for the script
 */
export function getScriptTypingDataMap(script: ScriptLangType) {
  const normalized_typing_lang = normalizeScriptOrThrow(script);
  const script_data = getScriptData(normalized_typing_lang);
  const normal_script_data = getScriptData('Normal');
  ensureTypingMapLoaded(script_data);
  type Item = [text: string, type: ListType, mappings: string[]];
  const mergeDuplicateTextMappings = (items: Item[]) => {
    // Merge items that end up with the same displayed text (and type), and keep mappings unique.
    // We do this at the end so we don't disturb index-based mapping during population.
    const keyToIndex = new Map<string, number>();
    const mappingSets: Set<string>[] = [];
    const out: Item[] = [];

    for (const [text, type, mappings] of items) {
      const key = `${text}\u0000${type}`;
      const existingIndex = keyToIndex.get(key);

      if (existingIndex === undefined) {
        const uniq: string[] = [];
        const set = new Set<string>();
        for (const m of mappings) {
          if (!set.has(m)) {
            set.add(m);
            uniq.push(m);
          }
        }
        out.push([text, type, uniq]);
        keyToIndex.set(key, out.length - 1);
        mappingSets.push(set);
      } else {
        const set = mappingSets[existingIndex];
        const targetMappings = out[existingIndex][2];
        for (const m of mappings) {
          if (!set.has(m)) {
            set.add(m);
            targetMappings.push(m);
          }
        }
      }
    }

    // Drop items that have no typing mappings.
    return out.filter(([, , mappings]) => mappings.length > 0);
  };
  const res: {
    common_krama_map: Item[];
    /** Contains mappings for script specific characters.
     * uplicate key mappings are handled in the common_krama_map.
     */
    script_specific_krama_map: Item[];
  } = {
    common_krama_map: script_data.krama_texts.map((text, i) => [
      text,
      listTypeFromKind(script_data.krama_kinds[i]),
      []
    ]),
    script_specific_krama_map: script_data.custom_script_chars_arr.map((val) => [
      val[0],
      listTypeFromKind(val[2]),
      []
    ])
  };

  /** A key without a krama in the typing map is read from the Normal krama (Step 2 of the
   * transliteration), the first index of its text wins */
  const normal_krama_index = new Map<string, number>();
  for (let i = 0; i < normal_script_data.krama_texts.length; i++) {
    const text = normal_script_data.krama_texts[i];
    if (text && !normal_krama_index.has(text)) normal_krama_index.set(text, i);
  }
  const typing_map_texts = new Set<string>();
  const multi_krama_keys: Item[] = [];
  const typing_trie = script_data.compact_typing_map;
  for (let i = 0; i < typing_trie.texts.length; i++) {
    const normal_text_map = typing_trie.texts[i];
    typing_map_texts.add(normal_text_map);
    if (normal_text_map === '') continue;

    const custom_back_ref = typing_trie.custom_back_ref[i];
    const krama = typing_trie.kramas[i];
    const has_next = (typing_trie.flags[i] & COMPACT_FLAG_HAS_NEXT) !== 0;

    if (custom_back_ref >= 0) {
      res.script_specific_krama_map[custom_back_ref][2].push(normal_text_map);
    } else if (krama && krama.length === 1) {
      const krama_index = krama[0] ?? -1;
      if (krama_index !== -1) {
        res.common_krama_map[krama_index][2].push(normal_text_map);
      }
    } else if (krama && krama.length > 1) {
      // A key of several krama (`x` -> क्ष). An intermediate typing state (`AU` of `AUM`) is
      // not a key of its own
      if (has_next || krama.some((k) => k === -1)) continue;
      const text = krama.map((k) => script_data.krama_texts[k] ?? '').join('');
      const last_krama = krama[krama.length - 1];
      const type = listTypeFromKind(script_data.krama_kinds[last_krama]);
      multi_krama_keys.push([text, type, [normal_text_map]]);
    } else if (!krama?.length) {
      // a prefix of longer keys which is a character too (`sh` -> श, the start of `shh`)
      const krama_index = normal_krama_index.get(normal_text_map);
      if (krama_index !== undefined) res.common_krama_map[krama_index][2].push(normal_text_map);
    }
  }
  // the keys which are not in the typing map at all (`m` -> म), read by their code point
  for (const [text, krama_index] of normal_krama_index) {
    if (typing_map_texts.has(text) || [...text].length !== 1) continue;
    res.common_krama_map[krama_index][2].push(text);
  }

  // A key whose character this script lacks falls back to an empty text (`.a1` to the
  // a1 mAtrA, which is the empty a mAtrA in Devanagari), nothing to show for it
  res.common_krama_map = mergeDuplicateTextMappings([
    ...res.common_krama_map,
    ...multi_krama_keys
  ]).filter(([text]) => text !== '');
  // the context clearing `q` has no text
  res.script_specific_krama_map = mergeDuplicateTextMappings(res.script_specific_krama_map).filter(
    ([text]) => text !== ''
  );

  return res;
}

/*

Old Approach without `setRangeText`

async function handleTypingInputEvent(
  typingContext: ReturnType<typeof createTypingContext>,
  event: any,
  onValueChange?: (updatedValue: string) => void,
  enabled_?: boolean
) {
  const enabled = enabled_ ?? true;
  if (!enabled) {
    onValueChange?.(event.currentTarget.value);
    return;
  }
  // react synthetic event handling
  const isReactSyntheticEvent = 'nativeEvent' in event;
  const isInputEvent = isReactSyntheticEvent
    ? typeof InputEvent !== 'undefined' &&
      event?.nativeEvent instanceof InputEvent &&
      event.nativeEvent.data !== null
    : typeof InputEvent !== 'undefined' && event instanceof InputEvent && event.data !== null;
  const inputElement = isReactSyntheticEvent ? event.nativeEvent.target : event.currentTarget;
  if (isInputEvent) {
    if (isReactSyntheticEvent && onValueChange) {
      // extra step required in react
      onValueChange(event.currentTarget.value);
    }
    await typingContext.ready;

    const inputData = isReactSyntheticEvent ? event.nativeEvent.data : event.data;
    const { diff_add_text, to_delete_chars_count } = typingContext.takeKeyInput(inputData);
    const currentValue = inputElement.value;
    const cursorPosition = (inputElement.selectionStart ?? 0) + 1;

    // Split the text into three parts: before cursor, changed part, and after cursor
    const deleteStartPosition = cursorPosition - to_delete_chars_count - 2;
    const textBeforeCursor = currentValue.substring(0, deleteStartPosition);
    const transliteratedText = diff_add_text;

    let textAfterCursor = '';
    const isAtEnd = currentValue.length + 1 === cursorPosition;
    const isNotAtEnd = currentValue.length + 1 !== cursorPosition;

    if (isAtEnd) {
      textAfterCursor = currentValue.substring(cursorPosition + 1);
    } else if (isNotAtEnd) {
      textAfterCursor = currentValue.substring(cursorPosition - 1);
    }

    const newCursorPosition = textBeforeCursor.length + transliteratedText.length;
    const updatedValue = textBeforeCursor + transliteratedText + textAfterCursor;

    // Update the input element
    inputElement.value = updatedValue;
    inputElement.focus();
    inputElement.selectionStart = newCursorPosition;
    inputElement.selectionEnd = newCursorPosition;

    onValueChange?.(updatedValue);
  } else {
    // Handle non-character events (delete, backspace, paste, etc.)
    onValueChange?.(inputElement.value);
    typingContext.clearContext();
  }
}

*/
