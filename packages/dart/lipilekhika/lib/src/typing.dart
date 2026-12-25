/// Typing context functions for LipiLekhika.
///
/// This module provides high-level functions for real-time character-by-character
/// input typing with transliteration support.
library;

import 'package:meta/meta.dart';

import 'direct.dart';
import 'main.dart' show direct, getNormalizedScriptName;
import 'rust/api/typing.dart' as rust_typing;

// Re-export types from the generated bindings
export 'rust/api/typing.dart'
    show
        TypingContextOptions,
        ListType,
        TypingDataMapItem,
        ScriptTypingDataMap,
        KramaDataItem;

/// Default time in milliseconds after which the context will be cleared automatically.
int get defaultAutoContextClearTimeMs =>
    rust_typing.defaultAutoContextClearTimeMs().toInt();

/// Default value for using native numerals while typing.
bool get defaultUseNativeNumerals => rust_typing.defaultUseNativeNumerals();

/// Default value for including inherent vowels while typing.
/// By default avoids schwa deletion.
bool get defaultIncludeInherentVowel =>
    rust_typing.defaultIncludeInherentVowel();

/// Result of processing a single key in a typing context.
@immutable
final class TypingDiff {
  const TypingDiff({
    required this.toDeleteCharsCount,
    required this.diffAddText,
    required this.contextLength,
  });

  /// Number of characters (code points) that should be deleted from the current input state.
  final BigInt toDeleteCharsCount;

  /// Text that should be inserted into the current input state.
  final String diffAddText;

  /// Remaining internal context length (0 means context was cleared).
  final BigInt contextLength;

  @override
  bool operator ==(Object other) =>
      other is TypingDiff &&
      other.toDeleteCharsCount == toDeleteCharsCount &&
      other.diffAddText == diffAddText &&
      other.contextLength == contextLength;

  @override
  int get hashCode =>
      Object.hash(toDeleteCharsCount, diffAddText, contextLength);

  @override
  String toString() =>
      'TypingDiff(toDeleteCharsCount: $toDeleteCharsCount, diffAddText: $diffAddText, '
      'contextLength: $contextLength)';
}

/// The small numbers of the diffs: a new [BigInt] is slower than the key itself
final List<BigInt> _bigInts = List.generate(16, BigInt.from);

BigInt _bigInt(int n) => n < _bigInts.length ? _bigInts[n] : BigInt.from(n);

/// Stateful isolated context for character-by-character input typing, see [createTypingContext].
///
/// It holds a Rust object, which is freed by [dispose] or after the context is garbage collected.
final class TypingContext {
  /// Creates a new typing context for the given script/language.
  ///
  /// Throws an exception if an invalid script name is provided.
  factory TypingContext({
    required String typingLang,
    rust_typing.TypingContextOptions? options,
  }) {
    // (of an unknown name it throws)
    final script = getNormalizedScriptName(typingLang);
    final useNativeNumerals =
        options?.useNativeNumerals ?? _defaultUseNativeNumerals;
    final includeInherentVowel =
        options?.includeInherentVowel ?? _defaultIncludeInherentVowel;
    final clearTimeMs = options?.autoContextClearTimeMs.toSigned(64).toInt() ??
        _defaultClearTimeMs;
    return TypingContext._(
      direct.newTypingContext(
        direct.scriptId(script)!,
        clearTimeMs,
        useNativeNumerals,
        includeInherentVowel,
      ),
      script,
      useNativeNumerals,
      includeInherentVowel,
    );
  }

  TypingContext._(
    this._context,
    this._script,
    this._useNativeNumerals,
    this._includeInherentVowel,
  );

  final DirectTypingContext _context;
  final String _script;
  bool _useNativeNumerals;
  bool _includeInherentVowel;

  /// Clears all internal state and contexts.
  void clearContext() => _context.clear();

  /// Accepts character-by-character input and returns the diff relative to the previous output.
  TypingDiff takeKeyInput({required String key}) {
    final diff = _context.takeKey(key);
    return TypingDiff(
      toDeleteCharsCount: _bigInt(DirectTypingContext.deletedOf(diff)),
      diffAddText: _context.textOf(diff),
      contextLength: _bigInt(DirectTypingContext.contextLengthOf(diff)),
    );
  }

  /// Updates whether native numerals should be used for subsequent typing.
  void updateUseNativeNumerals({required bool useNativeNumerals}) {
    _context.setOptions(useNativeNumerals, _includeInherentVowel);
    _useNativeNumerals = useNativeNumerals;
  }

  /// Updates whether inherent vowels should be included for subsequent typing.
  void updateIncludeInherentVowel({required bool includeInherentVowel}) {
    _context.setOptions(_useNativeNumerals, includeInherentVowel);
    _includeInherentVowel = includeInherentVowel;
  }

  /// Gets whether native numerals are currently enabled.
  bool getUseNativeNumerals() => _useNativeNumerals;

  /// Gets whether inherent vowels are currently included.
  bool getIncludeInherentVowel() => _includeInherentVowel;

  /// Returns the normalized script name.
  String getNormalizedScript() => _script;

  /// Frees the Rust object now. The context can not be used after this.
  void dispose() => _context.dispose();

  bool get isDisposed => _context.isDisposed;
}

final int _defaultClearTimeMs = defaultAutoContextClearTimeMs;
final bool _defaultUseNativeNumerals = defaultUseNativeNumerals;
final bool _defaultIncludeInherentVowel = defaultIncludeInherentVowel;

/// Creates a stateful isolated context for character by character input typing.
///
/// This is the main function which returns a context object with methods for
/// handling typing input. Different realtime schemes can be implemented using this.
///
/// [typingLang] - The script/language to type in
/// [options] - Optional configuration for the typing context
///
/// Returns a typing context object with the following methods:
/// - `clearContext()`: Clears all internal states and contexts
/// - `takeKeyInput(key)`: Accepts character input and returns the diff
/// - `updateUseNativeNumerals(value)`: Update native numerals setting
/// - `updateIncludeInherentVowel(value)`: Update inherent vowel setting
/// - `getUseNativeNumerals()`: Get current native numerals setting
/// - `getIncludeInherentVowel()`: Get current inherent vowel setting
///
/// Throws an exception if an invalid script name is provided.
///
/// Example:
/// ```dart
/// final ctx = createTypingContext(typingLang: 'Devanagari');
///
/// // Process each key press
/// final diff = ctx.takeKeyInput(key: 'k');
/// // diff.toDeleteCharsCount tells how many chars to delete, in code points (runes), not
/// // UTF-16 code units: a char outside the BMP (eg. Brahmi 𑀓) is 2 code units of a Dart String
/// // diff.diffAddText tells what text to add
/// ```
TypingContext createTypingContext({
  required String typingLang,
  rust_typing.TypingContextOptions? options,
}) {
  return TypingContext(typingLang: typingLang, options: options);
}

/// Returns the typing data map for a script.
///
/// This function can be used to compare the krama array of two scripts.
/// It's especially useful for brahmic scripts, as they have a direct correlation.
///
/// [script] - The script to get the typing data map for
///
/// Returns a ScriptTypingDataMap object containing:
/// - `commonKramaMap`: Mappings for common characters across scripts
/// - `scriptSpecificKramaMap`: Mappings for script-specific characters
///
/// Each mapping contains:
/// - `text`: The displayed character in the target script
/// - `listType`: One of ListType.anya, ListType.vyanjana, ListType.matra, ListType.svara
/// - `mappings`: List of input key sequences that produce this character
///
/// Throws an exception if an invalid script name is provided or if 'Normal' is used.
rust_typing.ScriptTypingDataMap getScriptTypingDataMap(String script) {
  return rust_typing.getScriptTypingDataMap(script: script);
}

/// Returns the krama data for a script (character + type pairs).
///
/// Used for comparing character sets between scripts. Each script's krama array
/// has a 1:1 correspondence at the same indices, making it useful for side-by-side
/// comparison of characters across Brahmic scripts.
///
/// [script] - The script/language name to get krama data for
///
/// Returns a list of KramaDataItem, where each item contains:
/// - `characterText`: The displayed character in the target script
/// - `listType`: One of ListType.anya, ListType.vyanjana, ListType.matra, ListType.svara
///
/// Throws an exception if an invalid script name is provided or if 'Normal' is used.
List<rust_typing.KramaDataItem> getScriptKramaData(String script) {
  return rust_typing.getScriptKramaData(script: script);
}

/// Returns every text a script reads when converting from it, with the other
/// spellings of its characters (`R^i` beside `RRi` in ITRANS, `x` for क्ष).
///
/// The texts which are only a step towards a longer one are included too (`O`
/// of ITRANS, on the way to `OM`), so to get the other spellings of a text keep
/// the ones which convert to the same text as it.
///
/// Throws an exception if an invalid script name is provided.
List<String> getScriptInputTexts(String script) {
  return rust_typing.getScriptInputTexts(script: script);
}
