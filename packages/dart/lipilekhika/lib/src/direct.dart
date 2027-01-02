/// The fast calls into the Rust library, with `dart:ffi` (`binding/src/direct.rs`): the rest goes
/// through flutter_rust_bridge, which makes a message of the arguments and the result of a call.
library;

import 'dart:ffi';
import 'dart:typed_data';

/// The texts of the calls. Rust makes and frees it, the fields are read here.
final class _Buffers extends Struct {
  external Pointer<Uint16> input;
  external Pointer<Uint16> output;
  @Size()
  external int outputLength;
}

typedef _TakeKeyNative = Int64 Function(Pointer<Void>, Int32);
typedef _TakeKey = int Function(Pointer<Void>, int);

/// A typing context of Rust
final class DirectTypingContext implements Finalizable {
  DirectTypingContext._(this._direct, this._pointer);

  final Direct _direct;
  Pointer<Void> _pointer;

  bool get isDisposed => _pointer == nullptr;

  void dispose() {
    if (isDisposed) return;
    _direct._typingFinalizer.detach(this);
    _direct._typingFree(_pointer);
    _pointer = nullptr;
  }

  Pointer<Void> get _live =>
      isDisposed ? throw StateError('the TypingContext is disposed') : _pointer;

  void clear() => _direct._typingClear(_live);

  void setOptions(bool useNativeNumerals, bool includeInherentVowel) =>
      _direct._typingSetOptions(_live, useNativeNumerals, includeInherentVowel);

  /// Takes the first character of [key]. The result has the numbers of the diff, [textOf] its text.
  int takeKey(String key) => _direct._takeKey(_live, _codePoint(key));

  static int deletedOf(int diff) => diff >>> 48;
  static int contextLengthOf(int diff) => diff >>> 40 & 0xff;

  /// The added text of [diff], the result of the last [takeKey]
  String textOf(int diff) {
    switch (diff >>> 32 & 0xff) {
      case 0:
        return '';
      case 1:
        return String.fromCharCode(diff & 0xffff);
      case 2:
        final units = _direct._twoUnits;
        units[0] = diff;
        units[1] = diff >>> 16;
        return String.fromCharCodes(units);
      default:
        _direct._typingDiffText(_live, _direct._buffers);
        return _direct._output();
    }
  }

  /// `-1` for an empty text, U+FFFD for a surrogate without its other half
  static int _codePoint(String key) {
    if (key.isEmpty) return -1;
    final first = key.codeUnitAt(0);
    if (first & 0xf800 != 0xd800) return first;
    if (first & 0xfc00 == 0xd800 && key.length > 1) {
      final second = key.codeUnitAt(1);
      if (second & 0xfc00 == 0xdc00) {
        return 0x10000 + ((first & 0x3ff) << 10 | second & 0x3ff);
      }
    }
    return 0xfffd;
  }
}

/// The functions of the library and the buffers of this isolate
final class Direct implements Finalizable {
  Direct(DynamicLibrary library)
      : _buffers = library.lookupFunction<Pointer<_Buffers> Function(),
            Pointer<_Buffers> Function()>('lipilekhika_buffers_new')(),
        _reserve = library.lookupFunction<
            Void Function(Pointer<_Buffers>, Size),
            void Function(
                Pointer<_Buffers>, int)>('lipilekhika_buffers_reserve'),
        _scriptId = library.lookupFunction<
            Int32 Function(Pointer<_Buffers>, Size),
            int Function(Pointer<_Buffers>, int)>('lipilekhika_script_id'),
        _transliterate = library.lookupFunction<
            Void Function(Pointer<_Buffers>, Size, Uint8, Uint8),
            void Function(
                Pointer<_Buffers>, int, int, int)>('lipilekhika_transliterate'),
        _typingNew = library.lookupFunction<
            Pointer<Void> Function(Uint8, Uint64, Bool, Bool),
            Pointer<Void> Function(
                int, int, bool, bool)>('lipilekhika_typing_new'),
        _typingFree = library.lookupFunction<Void Function(Pointer<Void>),
            void Function(Pointer<Void>)>('lipilekhika_typing_free'),
        // (a leaf call: it takes less time than to tell the VM that the isolate is in native code)
        _takeKey = library.lookupFunction<_TakeKeyNative, _TakeKey>(
          'lipilekhika_typing_take_key',
          isLeaf: true,
        ),
        _typingDiffText = library.lookupFunction<
            Void Function(Pointer<Void>, Pointer<_Buffers>),
            void Function(Pointer<Void>,
                Pointer<_Buffers>)>('lipilekhika_typing_diff_text'),
        _typingClear = library.lookupFunction<Void Function(Pointer<Void>),
            void Function(Pointer<Void>)>('lipilekhika_typing_clear'),
        _typingSetOptions = library.lookupFunction<
            Void Function(Pointer<Void>, Bool, Bool),
            void Function(
                Pointer<Void>, bool, bool)>('lipilekhika_typing_set_options'),
        _typingFinalizer = NativeFinalizer(
          library.lookup('lipilekhika_typing_free'),
        ),
        _buffersFinalizer = NativeFinalizer(
          library.lookup('lipilekhika_buffers_free'),
        ) {
    _buffersFinalizer.attach(this, _buffers.cast());
  }

  final Pointer<_Buffers> _buffers;
  final void Function(Pointer<_Buffers>, int) _reserve;
  final int Function(Pointer<_Buffers>, int) _scriptId;
  final void Function(Pointer<_Buffers>, int, int, int) _transliterate;
  final Pointer<Void> Function(int, int, bool, bool) _typingNew;
  final void Function(Pointer<Void>) _typingFree;
  final _TakeKey _takeKey;
  final void Function(Pointer<Void>, Pointer<_Buffers>) _typingDiffText;
  final void Function(Pointer<Void>) _typingClear;
  final void Function(Pointer<Void>, bool, bool) _typingSetOptions;
  final NativeFinalizer _typingFinalizer;
  final NativeFinalizer _buffersFinalizer;

  final _twoUnits = Uint16List(2);

  /// A view of the input buffer. A longer one than [_maxKeptInput] is not kept.
  Uint16List _input = Uint16List(0);
  static const _minInput = 1024;
  static const _maxKeptInput = 32 * 1024;

  final Map<String, int> _scriptIds = {};

  void _setInput(String text) {
    final length = text.length;
    if (length > _input.length ||
        (_input.length > _maxKeptInput && length <= _maxKeptInput)) {
      final size = length < _minInput ? _minInput : length;
      _reserve(_buffers, size);
      _input = _buffers.ref.input.asTypedList(size);
    }
    final input = _input;
    for (var i = 0; i < length; i++) {
      input[i] = text.codeUnitAt(i);
    }
  }

  String _output() {
    final length = _buffers.ref.outputLength;
    if (length == 0) return '';
    return String.fromCharCodes(_buffers.ref.output.asTypedList(length));
  }

  /// The id of a script or language name, `null` if it is not one
  int? scriptId(String name) {
    final known = _scriptIds[name];
    if (known != null) return known;
    _setInput(name);
    final id = _scriptId(_buffers, name.length);
    if (id < 0) return null;
    return _scriptIds[name] = id;
  }

  /// [text] without custom options, between two scripts of [scriptId]
  String transliterate(String text, int fromId, int toId) {
    if (fromId == toId) return text;
    _setInput(text);
    _transliterate(_buffers, text.length, fromId, toId);
    return _output();
  }

  /// A typing context for a script of [scriptId]
  DirectTypingContext newTypingContext(
    int scriptId,
    int autoContextClearTimeMs,
    bool useNativeNumerals,
    bool includeInherentVowel,
  ) {
    final pointer = _typingNew(
      scriptId,
      autoContextClearTimeMs,
      useNativeNumerals,
      includeInherentVowel,
    );
    final context = DirectTypingContext._(this, pointer);
    _typingFinalizer.attach(context, pointer, detach: context);
    return context;
  }
}
