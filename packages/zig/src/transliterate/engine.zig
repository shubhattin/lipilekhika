//! The transliteration engine. The input is read once, from the start to the end, by two
//! functions:
//!
//! - `Run.step` reads the text at a position, whatever it is:
//!   1. A character that is copied as it is (space, punctuation, an ASCII digit when native
//!      numerals are off) or a preserved custom character.
//!   2. Step 1 (`matcher.zig`): the longest text of the text to krama map at this position.
//!   3. Step 2: a character without a match (or a match without a krama of its own) is the krama
//!      with the same text. An unknown character is copied.
//!
//!   Before an item is written `Run.join` looks at the last ones: between a brahmic and an `other`
//!   script the inherent vowel, the halant and the mAtrA form of a vowel depend on what came
//!   before. After it the custom rules of the enabled options are applied (`custom_rules.zig`).
//! - `Run.readUsual` is a loop for the usual characters, the ones that are read on their own (or as
//!   a text of them) and written as one krama. What to do with one is a number of the action table
//!   of the script (`usual_chars.zig`), and one check tells if the next character could make a
//!   longer text with it. Everything else is left to `step`: the loop only makes the usual case
//!   fast.
//!
//! Tamil-Extended has its own handling in Step 1 (`tamil_ext.zig`) and when writing.
//!
//! The input does not have to be valid UTF-8: both functions read each character of it once as the
//! next one, and check it there. (What is looked at around it is only compared with the script data.)

const std = @import("std");
const Allocator = std.mem.Allocator;
const char_table = @import("../script_data/char_table.zig");
const data = @import("../script_data/data.zig");
const ListKind = data.ListKind;
const ScriptData = data.ScriptData;
const decode = @import("../script_data/decode.zig");
const usual = @import("../script_data/usual_chars.zig");
const custom_rules = @import("custom_rules.zig");
const encoding = @import("encoding.zig");
const text_units = encoding.text_units;
const Utf8 = encoding.Utf8;
const helpers = @import("helpers.zig");
const PrevItems = helpers.PrevItems;
const matcher = @import("matcher.zig");

pub const Error = Allocator.Error || error{InvalidUtf8};

/// How the items read before are used, from the types of the two scripts
pub const Mode = enum {
    /// brahmic -> brahmic, or other -> other without typing: not at all
    none,
    /// the inherent vowel (schwa) is written after a vyanjana
    brahmic_to_other,
    /// a vowel after a vyanjana is its mAtrA, a vyanjana without a vowel takes the halant
    other_to_brahmic,
    /// typing (`Normal`) into an `other` script: only the length of the context is used
    typing_to_other,
};

/// What is transliterated: a text at once, or typed (from `Normal`) key by key. It is known when
/// compiling, as typing has no custom options and a text no checkpoints.
pub const Use = enum { text, typing };

/// What is read at a position: a krama, or a text that is copied
const Item = struct {
    /// The text read
    text: []const u8 = "",
    /// Its kind in the brahmic script of the pair
    kind: ListKind = .none,
    is_halant: bool = false,
    is_nuqta: bool = false,
    /// Typing: longer keys start with this one, the context is kept while they can follow
    has_longer: bool = false,
    /// Nothing before it matters for what comes after it
    ends_context: bool = false,
    /// What is written for it: the text, if it has no kramas
    output: []const u8 = "",
    kramas: []const i16 = &.{},
};

/// Where typing can resume: a place between two tokens of the input. In one integer, as it is read by
/// the key after the one that wrote it: the CPU waits when what it reads was written in parts.
pub const Checkpoint = packed struct(u64) {
    /// position in the input
    in_pos: u24 = 0,
    /// length of the output for the input before it, which is settled
    out_len: u24 = 0,
    /// the context there
    prev: PrevItems = .{},
};
/// What can be typed without a break (see `TypingContext.commitContextStart`, much less is kept)
pub const max_typed_len = 1 << 20;

/// The two places where the next key can resume, so that a key takes the same time whatever the
/// length of the word.
///
/// Typing into Devanagari, after `k` -> `क्` `before_last` is before the `k` and `end` after it:
/// - the key `h` continues `k` to `kh`, which is read again from `before_last` on (`ख्`)
/// - the key `a` does not, only it is read, from `end` on, with the vyanjana before it (`क`)
pub const Checkpoints = struct {
    /// before the last token
    before_last: Checkpoint = .{},
    /// after it, or the same as `before_last` if every key can change it
    end: Checkpoint = .{},
    /// The entry of the map of the last token, `no_entry` if it is a character without one
    last_entry: u16 = no_entry,
};
const no_entry = std.math.maxInt(u16);

/// Units that are free in the output at the start of a step of `readUsual`
const room = 32;

/// A pass over an input in the encoding `E`
pub fn Run(comptime E: type, comptime use: Use) type {
    return struct {
        config: *const Config,
        text: []const Unit,
        /// The unit of `text` that is read next
        pos: usize = 0,
        out: *encoding.Output(Unit),
        /// Where each text written starts, only kept when there are custom rules (which replace the
        /// last ones)
        pieces: std.ArrayList(usize) = .empty,
        /// The last items read. The kinds are the ones of the brahmic script of the pair (in both
        /// directions).
        prev: PrevItems = .{},
        /// The entry of the map that was read last, `no_entry` for a character without one
        last_entry: u16 = no_entry,
        /// Typing: the text starts inside a word, whose start is not in the context any more
        starts_in_word: bool = false,
        /// Typing: ॐ at the end of the text was split (`splitOm`)
        is_om_split_at_end: bool = false,
        /// From Tamil-Extended: the superscript that was read with the match before it (the halant,
        /// mAtrA or Vedic svaras in between are read next), it is skipped
        skipped_superscript: ?usize = null,

        const Self = @This();
        pub const Encoding = E;
        pub const Unit = E.Unit;
        const Krama = encoding.Krama(Unit);

        /// What a transliteration works with: the data of the two scripts, and the options resolved
        /// once
        pub const Config = struct {
            from: *const ScriptData,
            to: *const ScriptData,
            /// The brahmic script of the two (`to` if there is none), whose krama kinds are used
            brahmic: *const ScriptData,
            mode: Mode,
            is_to_tamil_ext: bool,
            /// The map that is read: the keys of the target script (when typing, or with the
            /// `normal_to_all:use_typing_chars` option), else the one of the source script
            map: *const data.Map,
            /// The custom characters of the target script, if its keys are read
            customs: ?[]const data.CustomChar = null,
            /// What joins the items: the halant (to a brahmic script), else the inherent vowel
            joiner: Krama,
            kramas: *const encoding.KramaTable(Unit),
            use_native_numerals: bool = true,
            include_inherent_vowel: bool = false,
            /// The rules of the enabled custom options
            custom_rules: []const data.Rule = &.{},
            /// the `all_to_normal:preserve_specific_chars` option: the typing map of the source
            /// script, whose keys are written for its custom characters
            preserved_chars: ?*const data.TypingMap = null,

            /// Without custom options
            pub fn init(from: *const ScriptData, to: *const ScriptData) Config {
                const mode: Mode = if (from.is_brahmic and !to.is_brahmic)
                    .brahmic_to_other
                else if (!from.is_brahmic and to.is_brahmic)
                    .other_to_brahmic
                else if (use == .typing) .typing_to_other else .none;
                const kramas = E.kramas(to);
                var config: Config = .{
                    .from = from,
                    .to = to,
                    .brahmic = if (mode == .brahmic_to_other) from else to,
                    .mode = mode,
                    .is_to_tamil_ext = to.script == .tamil_extended,
                    .map = &from.map,
                    .joiner = kramas[if (to.is_brahmic) data.krama_halant else data.krama_schwa],
                    .kramas = kramas,
                };
                // (it is written like a krama of at most `text_units`, without a check for it)
                std.debug.assert(config.joiner.len <= text_units);
                if (use == .typing) config.readTypingChars();
                return config;
            }

            /// The keys of the target script are read
            pub fn readTypingChars(config: *Config) void {
                const typing_map = decode.getTypingMap(config.to);
                config.map = &typing_map.map;
                config.customs = typing_map.customs;
            }

            /// The `all_to_sinhala:use_conjunct_enabling_halant` option
            pub fn joinWithZwj(config: *Config) void {
                var buffer: [16]u8 = undefined;
                const joiner = std.fmt.bufPrint(&buffer, "{s}\u{200D}", .{config.to.halant}) catch unreachable;
                config.joiner = E.krama(joiner);
                std.debug.assert(config.joiner.len <= text_units);
            }

            inline fn hasRules(config: *const Config) bool {
                return use == .text and config.custom_rules.len != 0;
            }

            pub inline fn isFromTamilExt(config: *const Config) bool {
                return use == .text and config.from.script == .tamil_extended;
            }

            /// Whether `readUsual` can read the text
            fn hasUsualLoop(config: *const Config) bool {
                return config.custom_rules.len == 0 and config.preserved_chars == null and
                    config.customs == null and !config.isFromTamilExt() and
                    !(config.mode == .other_to_brahmic and config.include_inherent_vowel);
            }
        };

        /// Writes `text` to `out`, which is empty
        pub fn transliterate(config: *const Config, text: []const Unit, out: *encoding.Output(Unit)) Error!void {
            try out.reserve(E.capacityFor(text.len, config.from, config.to) + room);
            var run: Self = .{ .config = config, .text = text, .out = out };
            defer run.pieces.deinit(out.gpa);
            const has_usual_loop = config.hasUsualLoop();
            while (run.pos < text.len) {
                if (has_usual_loop and !run.isAfterSuperscript()) {
                    try run.readUsual();
                    if (run.pos >= text.len) break;
                }
                try run.step();
            }
            try run.finish();
        }

        /// Typing (`Normal`) into a script: all of `text`, which goes on after the text of
        /// `checkpoints`. They are set to where the next key can resume (if there is no error). Only
        /// what is new is written to `out`.
        ///
        /// - `starts_in_word`: the character typed before `text` belongs to the same word.
        ///
        /// Gives the length of the output before that, which did not change, and the length of the
        /// context (`0` if it can be cleared).
        pub fn typeText(
            config: *const Config,
            text: []const Unit,
            starts_in_word: bool,
            checkpoints: *Checkpoints,
            out: *encoding.Output(Unit),
        ) Error!struct { settled: usize, context_length: usize } {
            const start = resumeAt(config, checkpoints, text);
            out.list.items.len = 0;
            var run: Self = .{
                .config = config,
                .text = text,
                .pos = start.in_pos,
                .out = out,
                .prev = start.prev,
                .starts_in_word = starts_in_word,
            };
            var before_last = start;
            while (run.pos < text.len) {
                if (run.canResume()) before_last = run.checkpoint(start.out_len);
                try run.step();
            }
            const end = if (run.canResume()) run.checkpoint(start.out_len) else before_last;
            run.prev.clearIfSyllable();
            try run.finish();
            checkpoints.before_last = before_last;
            checkpoints.end = end;
            checkpoints.last_entry = run.last_entry;
            return .{ .settled = start.out_len, .context_length = run.prev.count() };
        }

        /// The checkpoint for `text`, which goes on after `checkpoints.end`. The last token is only
        /// read again if the next character continues it, or is a combining mark (which can split
        /// it, see `splitBeforeMark`).
        fn resumeAt(config: *const Config, checkpoints: *const Checkpoints, text: []const Unit) Checkpoint {
            const key = E.charAt(text, checkpoints.end.in_pos);
            const changes_last = key == encoding.end_of_text or helpers.isLatinCombiningMark(key) or
                (checkpoints.last_entry != no_entry and config.map.longer(checkpoints.last_entry, key) != 0);
            return if (changes_last) checkpoints.before_last else checkpoints.end;
        }

        /// Whether a checkpoint can be at `pos`. A token is read only from the text from its start, so
        /// the next key changes only the last one. That is not so after:
        /// - ॐ inside a word at the end of the text: it is split after the longest match, which can
        ///   change when the next key extends it
        /// - a Tamil-Extended superscript: a mAtrA goes before it
        inline fn canResume(run: *const Self) bool {
            return !run.is_om_split_at_end and !run.isAfterSuperscript();
        }

        inline fn checkpoint(run: *const Self, settled: usize) Checkpoint {
            return .{ .in_pos = @intCast(run.pos), .out_len = @intCast(settled + run.out.list.items.len), .prev = run.prev };
        }

        // ---- writing ----

        fn startPiece(run: *Self) Error!void {
            if (run.config.hasRules()) try run.pieces.append(run.out.gpa, run.out.list.items.len);
        }

        pub fn putText(run: *Self, text: []const u8) Error!void {
            if (text.len == 0) return;
            try run.startPiece();
            const len = E.lenOf(text);
            try run.out.reserve(len);
            E.write(run.out.list.addManyAsSliceAssumeCapacity(len), text);
        }

        inline fn put(run: *Self, krama: *const Krama) Error!void {
            if (krama.len > 0) try run.startPiece();
            try run.out.reserve(text_units);
            const list = &run.out.list;
            putUnits(list.items.ptr + list.items.len, krama);
            list.items.len += krama.len;
        }

        /// The text of the krama `index` of the target script, nothing if there is none (`-1`)
        pub fn putKrama(run: *Self, index: i16) Error!void {
            if (index < 0) return;
            const krama = &run.config.kramas[@intCast(index)];
            if (krama.len > text_units) return run.putText(run.config.to.kramaText(index));
            return run.put(krama);
        }

        /// The output ends with a Tamil-Extended superscript: a mAtrA, halant or Vedic svara written
        /// next goes before it
        inline fn isAfterSuperscript(run: *const Self) bool {
            return run.config.is_to_tamil_ext and helpers.isSuperscript(E.lastChar(run.out.list.items));
        }

        /// To Tamil-Extended, after an item was written from `start` on: if a superscript is before
        /// it, a mAtrA / halant or a Vedic svara goes before the superscript, and of a mAtrA which
        /// starts with the halant (்ரு²) only that.
        noinline fn moveBeforeSuperscript(run: *Self, start: usize, kind: ListKind) void {
            const out = run.out.list.items;
            const superscript = E.lastChar(out[0..start]);
            if (!helpers.isSuperscript(superscript)) return;
            const item = out[start..];
            const superscript_at = start - E.charLen(superscript);
            const halant = run.config.joiner.units[0..run.config.joiner.len];
            const is_matra = kind == .matra;
            const moved = if (std.mem.startsWith(Unit, item, halant) and (is_matra or item.len == halant.len))
                halant.len
            else if (is_matra or helpers.isVedicSvara(E.lastChar(item))) item.len else 0;
            std.mem.rotate(Unit, out[superscript_at .. start + moved], start - superscript_at);
        }

        /// Whether the last item is a vyanjana that still needs the inherent vowel or halant
        fn needsJoiner(run: *const Self) bool {
            return switch (run.config.mode) {
                .brahmic_to_other => run.prev.endsWithVyanjana(),
                .other_to_brahmic => run.prev.lastIsVyanjana(),
                .typing_to_other, .none => false,
            };
        }

        /// Called before an item is written: writes what the vyanjana before it still needs (the
        /// inherent vowel, the halant, or the item itself as its mAtrA), then adds the item to the
        /// context.
        ///
        /// Returns whether the item itself was written here: a vowel after a vyanjana (to a brahmic
        /// script) is its mAtrA, and not the vowel on its own.
        inline fn join(run: *Self, item: *const Item) Error!bool {
            const config = run.config;
            if (config.mode == .none) return false;
            const kind: ListKind = if (config.mode == .typing_to_other) .none else item.kind;
            // the syllable is complete, an `anya` after it starts with an empty context
            if (kind == .anya) run.prev.clearIfSyllable();
            var is_written = false;
            if (config.mode == .brahmic_to_other) {
                if (kind != .matra and !item.is_halant and !item.is_nuqta and run.needsJoiner()) {
                    try run.put(&config.joiner);
                }
            } else if (config.mode == .other_to_brahmic) {
                const start = run.out.list.items.len;
                const after_vyanjana = run.prev.lastIsVyanjana();
                const needs_halant = if (config.include_inherent_vowel)
                    // the skipped halant is added when a vyanjana follows
                    kind == .vyanjana and run.prev.endsWithVyanjana()
                else
                    // default transliteration behavior (without schwa deletion)
                    after_vyanjana and !item.is_halant;
                is_written = after_vyanjana and (kind == .svara or kind == .matra);
                if (is_written and kind == .svara) {
                    if (item.kramas.len != 0 and item.kramas[0] >= 0) {
                        try run.putKrama(config.kramas[@intCast(usual.after_vyanjana + item.kramas[0])].written);
                    }
                } else if (is_written) {
                    try run.putText(item.text);
                } else if (needs_halant) {
                    try run.put(&config.joiner);
                }
                if (config.is_to_tamil_ext) run.moveBeforeSuperscript(start, .matra);
            }
            // Typing: the context is also kept after a superscript, so that a Vedic svara typed next
            // goes before it (eg `RR` -> `ரூ²`)
            if (use == .typing and !item.has_longer and kind != .vyanjana and !run.endsWithSuperscript(item.kramas)) {
                run.prev.clear();
            } else {
                run.prev.push(kind, item.is_nuqta);
            }
            return is_written;
        }

        /// Whether the output or the last one of `kramas` ends with a superscript
        fn endsWithSuperscript(run: *const Self, kramas: []const i16) bool {
            if (!run.config.is_to_tamil_ext) return false;
            if (kramas.len != 0) {
                const last = kramas[kramas.len - 1];
                if (last >= 0 and run.config.kramas[@intCast(last)].ends_with_superscript) return true;
            }
            return run.isAfterSuperscript();
        }

        /// Writes an item, which was read from `start` on
        inline fn write(run: *Self, item: *const Item, start: usize) Error!void {
            const has_rules = run.config.hasRules();
            if (!try run.join(item)) {
                const item_start = run.out.list.items.len;
                try run.putText(item.output);
                for (item.kramas, 1..) |krama, next| {
                    try run.putKrama(krama);
                    // The rules see every piece of a match, not only the last: Romanized sh (स्ह) ->
                    // ස්‍හ with the Sinhala conjunct ZWJ, Sinhala ඟ (ङ्ग) -> nga, or -> ंग with the
                    // anusvAra option
                    if (has_rules and next < item.kramas.len) {
                        try custom_rules.apply(run, start, item.kramas[0..next], item.kramas[next]);
                    }
                }
                if (run.config.is_to_tamil_ext and item.kramas.len != 0) {
                    run.moveBeforeSuperscript(item_start, run.config.to.kramaKind(item.kramas[item.kramas.len - 1]));
                }
            }
            if (item.ends_context) run.prev.clear();
            if (has_rules and item.kramas.len != 0) try custom_rules.apply(run, start, item.kramas, null);
        }

        /// The inherent vowel / halant that a last vyanjana still needs
        inline fn finish(run: *Self) Error!void {
            const config = run.config;
            const is_kept = config.mode == .other_to_brahmic and config.include_inherent_vowel;
            if (is_kept or !run.needsJoiner()) return;
            const start = run.out.list.items.len;
            try run.put(&config.joiner);
            if (config.is_to_tamil_ext) run.moveBeforeSuperscript(start, .matra);
        }

        // ---- reading ----

        /// Reads the text at `pos`: one character or the longest text of the map there
        fn step(run: *Self) Error!void {
            const start = run.pos;
            var item: Item = .{};
            var utf8: [4]u8 = undefined;
            if (try run.read(&item, &utf8)) try run.write(&item, start);
        }

        /// Whether `c` is a custom character of the source script whose key is written. (Not if it
        /// starts a longer text, the Sinhala ZWJ + al-lakuna `‍්` is a halant.)
        fn readPreservedChar(run: *const Self, c: u21, item: *Item) bool {
            const typing_map = run.config.preserved_chars orelse return false;
            var i = typing_map.customs.len;
            const custom = while (i > 0) {
                i -= 1;
                const custom = &typing_map.customs[i];
                if (Utf8.charAt(custom.text, 0) == c and custom.text.len == Utf8.charLen(c)) break custom;
            } else return false;
            if (matcher.isOnlyReadInLongerText(run, c)) return false;
            item.text = custom.text;
            item.kind = custom.kind;
            item.is_nuqta = c == run.config.brahmic.nuqta_char;
            if (custom.key) |key| item.output = typing_map.map.entries[key].text;
            return true;
        }

        /// Reads the item at `pos` to `item` (which is `.{}`), `false` if nothing is written for it.
        /// (`utf8` holds the text of an unknown character.)
        inline fn read(run: *Self, item: *Item, utf8: *[4]u8) Error!bool {
            const config = run.config;
            const from = config.from;
            const start = run.pos;
            const c = E.charAt(run.text, start);
            if (c == encoding.invalid) return error.InvalidUtf8;
            run.pos += E.charLen(c);
            if (config.isFromTamilExt()) {
                if (run.skipped_superscript) |skipped| if (start >= skipped) {
                    // a superscript that was read with a match before it (and is not inside another)
                    run.skipped_superscript = null;
                    if (start == skipped) return false;
                };
            }
            if (use == .text and run.readPreservedChar(c, item)) return true;

            // Step 1: Search for the character in the text to krama map
            const first = config.map.chars.get(c);
            const is_kept_digit = !config.use_native_numerals and c >= '0' and c <= '9';
            run.last_entry = no_entry;
            if (first < char_table.direct_krama_flag and !is_kept_digit) {
                if (matcher.match(run, first, start)) |index| run.last_entry = index;
            }
            item.is_nuqta = c == config.brahmic.nuqta_char;
            if (run.last_entry != no_entry) {
                const entry = &config.map.entries[run.last_entry];
                item.text = entry.text;
                item.is_nuqta = item.is_nuqta and entry.is_char;
                item.has_longer = entry.hasLonger();
                if (config.customs) |customs| if (entry.custom != data.Entry.no_custom) {
                    // A key that is a custom script character of the target script
                    item.kind = customs[entry.custom].kind;
                    item.output = customs[entry.custom].text;
                    return true;
                };
                item.kind = entry.kind;
                item.is_halant = (entry.krama.len == 1 and entry.krama[0] == data.krama_halant) or
                    // (a Tamil-Extended mAtrA can start with the halant: ்ரு²)
                    (config.isFromTamilExt() and std.mem.startsWith(u8, entry.text, from.halant));
                // (to a brahmic script only one with a krama of its own keeps the context)
                item.has_longer = item.has_longer and (entry.has_krama or config.mode != .other_to_brahmic);
                item.kramas = entry.krama;
                if (entry.hasOutput()) return true;
            } else {
                // Step 2: Search for it in the krama texts
                const krama: i16 = if (is_kept_digit)
                    -1
                else if (first < char_table.direct_krama_flag)
                    from.kramaOfChar(c)
                else if (first < char_table.skip_char_tag)
                    @intCast(first & ~char_table.direct_krama_flag)
                else
                    -1;
                item.text = utf8[0 .. std.unicode.utf8Encode(c, utf8) catch unreachable];
                if (krama != -1) {
                    item.kind = .ofKrama(krama);
                    item.is_halant = krama == data.krama_halant;
                    item.kramas = decode.oneKrama(krama);
                    return true;
                }
            }

            // Not read as any krama: written as it is. A ZWJ / ZWNJ only changes how a Brahmic text is
            // shown (a conjunct, half form or the eyelash ra र‍्), it is not written in Normal /
            // Romanized and does not end the syllable: क्‍ष and क‍्ष are kSha (were k‍Sha and ka‍Sha)
            if (config.mode == .brahmic_to_other and (c == helpers.zwj or c == helpers.zwnj)) return false;
            // (the start of longer keys keeps the context in typing, like `c` of `ch`)
            const is_prefix = item.kramas.len != 0;
            item.kind = .none;
            item.is_halant = c == config.brahmic.halant_char and item.text.len == Utf8.charLen(c);
            item.has_longer = item.has_longer and is_prefix;
            item.ends_context = !(is_kept_digit or (is_prefix and use == .typing));
            item.output = item.text;
            item.kramas = &.{};
            return true;
        }

        /// The text at `pos` starts with a usual character that the next one seems to continue: follows
        /// the map to the longest text.
        ///
        /// Returns its item and its end, `null` if it is left to `step`.
        fn followUsual(table: *const usual.UsualChars, text: []const Unit, pos: usize) ?struct { item: usual.Item, end: usize } {
            const first = E.usualChar(text, pos, table.block);
            var item = table.items[first.index];
            var entry = &table.entry_items[table.entries[first.index]];
            var end = pos + first.len;
            var is_followed = false;
            while (true) {
                const next = E.usualChar(text, end, table.block);
                // (`0` is "no character" in `next`)
                if (next.index == 0) return null;
                if (next.index == usual.no_index) {
                    // one without an index can continue it, or be a combining mark that splits it (see
                    // `splitBeforeMark`)
                    if (end < text.len) return null;
                    break;
                }
                const longer = if (next.index == entry.next[0])
                    entry.longer[0]
                else if (next.index == entry.next[1]) entry.longer[1] else break;
                is_followed = true;
                entry = &table.entry_items[longer];
                end += next.len;
            }
            // (the item of a character has also what it is as a next one, or that it is a digit)
            if (is_followed) item = entry.item;
            return .{ .item = item, .end = end };
        }

        /// Reads the usual characters from `pos` on, up to one that is left to `step`.
        ///
        /// - Where the output goes is in two pointers, which stay in registers.
        /// - `room` units are free at the start of each step, so what is written for a character is
        ///   one store, without a check of its length.
        /// - Of the context only `state` is kept, whether a vyanjana needs its joiner: with it the
        ///   krama is read from the other half of the table, where the joiner is before it. What
        ///   needs more of the context (a nuqta, custom rules, typing) is not read here.
        noinline fn readUsual(run: *Self) Error!void {
            const config = run.config;
            const kramas = config.kramas;
            const table = &config.from.usual_chars;
            const block = table.block;
            const slow_bits: usual.Item = usual.slow | (if (config.use_native_numerals) 0 else usual.ascii_digit);
            const state_mask: usize = if (config.mode == .none) 0 else usual.after_vyanjana;
            const text = run.text;
            const list = &run.out.list;
            try run.out.reserve(room);
            var at = list.items.ptr + list.items.len;
            var limit = list.items.ptr + list.capacity - room;
            var state: usize = if (run.needsJoiner()) usual.after_vyanjana else 0;
            // the character or text that is read, from `pos` to `end`
            var pos = run.pos;
            var end = pos;
            var item: usual.Item = undefined;
            {
                const first = E.usualChar(text, pos, block);
                item = table.items[first.index];
                end += first.len;
            }
            while (true) {
                var next = E.usualChar(text, end, block);
                var next_item = table.items[next.index];
                if (item & ((next_item >> usual.class_shift) | slow_bits) != 0) {
                    @branchHint(.unlikely);
                    // (only a character that the next one seems to continue is in the map, and a digit
                    // that is kept does not start a longer text)
                    const is_continued = item & (next_item >> usual.class_shift) != 0;
                    if (!is_continued or item & slow_bits & usual.ascii_digit != 0) break;
                    const longest = followUsual(table, text, pos) orelse break;
                    item = longest.item;
                    if (item & slow_bits != 0) break;
                    end = longest.end;
                    next = E.usualChar(text, end, block);
                    next_item = table.items[next.index];
                }
                const index: usize = @intCast((item >> usual.krama_shift) & 0xff);
                const krama = &kramas[state | index];
                if (@intFromPtr(at) > @intFromPtr(limit)) {
                    @branchHint(.unlikely);
                    list.items.len = at - list.items.ptr;
                    try run.out.reserve(room);
                    at = list.items.ptr + list.items.len;
                    limit = list.items.ptr + list.capacity - room;
                }
                if (krama.usual_len == Krama.not_usual) {
                    @branchHint(.unlikely);
                    const written = &kramas[if (state != 0) krama.written else index];
                    if (written.len > text_units) break;
                    if (state != 0 and krama.has_joiner) {
                        putUnits(at, &config.joiner);
                        at += config.joiner.len;
                    }
                    putUnits(at, written);
                    at += written.len;
                    // (what comes next can go before a superscript)
                    if (written.ends_with_superscript) {
                        state = @as(usize, @intCast((item >> usual.krama_shift) & 0xfff)) & state_mask;
                        pos = end;
                        break;
                    }
                } else {
                    putUnits(at, krama);
                    at += krama.usual_len;
                }
                state = @as(usize, @intCast((item >> usual.krama_shift) & 0xfff)) & state_mask;
                pos = end;
                end += next.len;
                item = next_item;
            }
            list.items.len = at - list.items.ptr;
            // (if nothing was read, `prev` can have more than `state`)
            if (pos == run.pos) return;
            run.pos = pos;
            run.prev.clear();
            if (state != 0) run.prev.push(.vyanjana, false);
        }

        /// Stores all of the units of a krama of at most `text_units` (which is faster than its
        /// length), there is room for them
        inline fn putUnits(at: [*]Unit, krama: *const Krama) void {
            at[0..text_units].* = krama.units;
        }
    };
}
