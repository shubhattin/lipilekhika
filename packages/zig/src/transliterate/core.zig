//! Port of `transliterate/transliterate.rs`: the transliteration core.
//!
//! `transliterateTextCore` reads the input once, character by character:
//!
//! 1. The input is prepared: the typing aliases, then the custom rules that are a plain replace
//!    on the input (`applyCustomReplaceRules`).
//! 2. A character that is copied as it is (space, punctuation, an ASCII digit when native
//!    numerals are off, a preserved custom character) is emitted and the loop goes on.
//! 3. Step 1 (`matcher.zig`): the longest text of the text to krama map at this position.
//!    `emitMatch` writes its krama in the target script.
//! 4. Step 2 (`emitKramaChar`): a character without a match (or a match without a krama of its
//!    own) is looked up in the krama array directly. An unknown character is copied.
//! 5. Before every item is written `prevContextCleanup` (`context.zig`) looks at the last items.
//! 6. After every match the custom rules of the enabled options are applied on the end of the
//!    result (`custom_rules.zig`), and at the end the ones that are a plain replace on the output.
//!
//! Memory: every buffer comes from `Scratch` (reused between calls); nothing else is allocated.

const std = @import("std");
const Allocator = std.mem.Allocator;
const helpers = @import("helpers.zig");
const ctx_mod = @import("context.zig");
const Ctx = ctx_mod.Ctx;
const ContextMode = ctx_mod.ContextMode;
const Next = ctx_mod.Next;
const custom_rules = @import("custom_rules.zig");
const matcher = @import("matcher.zig");
const schema = @import("../script_data/schema.zig");
const ScriptData = schema.ScriptData;
const List = schema.List;
const Rule = schema.Rule;
const Script = @import("../scripts.zig").Script;
const CustomOptions = @import("../custom_options.zig").CustomOptions;
const Error = helpers.Error;

pub const TransliterationFnOptions = ctx_mod.TransliterationFnOptions;

/// Out of memory, or the input is not valid UTF-8 (checked while it is read).
pub const CoreError = Error || error{InvalidUtf8};

/// The working buffers of the core, reused between calls (typing mode re-transliterates the
/// context on every key). Free them with `deinit`.
pub const Scratch = struct {
    /// char table of the input (see `InputTextCursor`)
    chars: std.ArrayList(helpers.CharEntry) = .empty,
    /// piece offsets of the output
    offsets: std.ArrayList(u32) = .empty,
    /// the input after the typing aliases
    alias: std.ArrayList(u8) = .empty,
    alias_tmp: std.ArrayList(u8) = .empty,
    /// the input / output replace rules
    replace_in: custom_rules.ReplaceBuffers = .{},
    replace_out: custom_rules.ReplaceBuffers = .{},
    /// the resolved custom rules
    rules: std.ArrayList(*const Rule) = .empty,

    pub fn deinit(s: *Scratch, gpa: Allocator) void {
        s.chars.deinit(gpa);
        s.offsets.deinit(gpa);
        s.alias.deinit(gpa);
        s.alias_tmp.deinit(gpa);
        s.replace_in.deinit(gpa);
        s.replace_out.deinit(gpa);
        s.rules.deinit(gpa);
        s.* = undefined;
    }
};

// ---- the steps ----

/// The superscript of a Tamil-Extended match that was read with it (see `ta_ext_skip_index`)
inline fn skipConsumedTaExtSuperscript(ctx: *Ctx, text_index: usize) bool {
    if (ctx.ta_ext_skip_index == -1 or @as(isize, @intCast(text_index)) < ctx.ta_ext_skip_index) return false;
    ctx.ta_ext_skip_index = -1;
    ctx.cursor.advance(1);
    return true;
}

/// skip certain chars (preserve as-is), they also end the context
fn emitSkipChar(ctx: *Ctx, ch: u21) Error!void {
    ctx.cursor.advance(1);
    if (ctx.mode != .none) {
        _ = try ctx.prevContextCleanup(" ", null, null);
        ctx.prev_context.clear();
    }
    try ctx.result.emitChar(ch);
}

/// latin digits passthrough if native numerals disabled
noinline fn emitAsciiDigit(ctx: *Ctx, ch: u21) Error!void {
    ctx.cursor.advance(1);
    const digit_strs = [_][]const u8{ "0", "1", "2", "3", "4", "5", "6", "7", "8", "9" };
    // cleanup first, so a pending halant/schwa goes before the digit (k0 -> क्0)
    _ = try ctx.prevContextCleanup(digit_strs[ch - '0'], null, null);
    try ctx.result.emitChar(ch);
}

/// Preserve mode: custom script chars when converting to Normal (unless it starts a longer text,
/// the Sinhala ZWJ + al-lakuna `‍්` is a halant)
///
/// Returns `true` when the character was a custom script character (written as its Normal key)
noinline fn emitPreservedCustomChar(ctx: *Ctx, ch: u21, text_index: usize) Error!bool {
    const from_script_data = ctx.from_script_data;
    const cs: helpers.CharStr = .init(ch);
    const custom_idx = from_script_data.customScriptCharIndexOfText(cs.slice()) orelse return false;
    if (matcher.onlyReadInLongerText(from_script_data, &ctx.cursor, text_index)) return false;
    const custom = &from_script_data.custom_script_chars_arr[custom_idx];
    const list_item = if (custom.list_ref) |i| from_script_data.listAt(i) else null;
    _ = try ctx.prevContextCleanup(custom.text, list_item, null);

    const normal_text = blk: {
        const i = custom.back_ref orelse break :blk "";
        if (i < 0 or @as(usize, @intCast(i)) >= from_script_data.typing_text_to_krama_map.len) break :blk "";
        break :blk from_script_data.typing_text_to_krama_map[@intCast(i)].text;
    };
    try ctx.result.emit(normal_text);
    ctx.cursor.advance(helpers.codepointCount(custom.text));
    return true;
}

/// The characters that are copied as they are (not looked up in the script data).
///
/// Returns `true` when the character was one of them (it is emitted and advanced over)
inline fn emitPassthroughChar(ctx: *Ctx, ch: u21, text_index: usize) Error!bool {
    if (helpers.isSkipChar(ch) and !(ch == '~' and ctx.tilde_is_text)) {
        try emitSkipChar(ctx, ch);
        return true;
    }
    if (ch >= '0' and ch <= '9' and !ctx.use_native_numerals) {
        try emitAsciiDigit(ctx, ch);
        return true;
    }
    return ctx.preserve_specific_chars and try emitPreservedCustomChar(ctx, ch, text_index);
}

/// brahmic -> other: the list item (type info) that stands for a match of the brahmic text
fn sourceListItemOfMatch(ctx: *const Ctx, map: *const schema.TextToKramaMap, krama: []const i16) ?*const List {
    const from_script_data = ctx.from_script_data;
    // pick a brahmic list item (from-script) if available
    if (!ctx.use_typing_chars) {
        if (map.fallback_list_ref) |i| if (from_script_data.listAt(i)) |item| return item;
    }
    if (krama.len == 0) return null;
    if (ctx.is_from_tamil_ext) {
        var any_matra = false;
        var any_vyanjana = false;
        var any_none = false;
        for (krama) |k| {
            if (from_script_data.listItemOfKrama(k)) |item| {
                any_matra = any_matra or item.isMatra();
                any_vyanjana = any_vyanjana or item.isVyanjana();
            } else any_none = true;
        }
        // a mixture of vyanjana and mAtrA is an anya
        if (any_matra and any_vyanjana) return &List.anya_item;
        if (krama.len > 1 and any_none) return from_script_data.listItemOfKrama(krama[krama.len - 1]);
    }
    return from_script_data.listItemOfKrama(krama[0]);
}

/// other -> brahmic: the context update for a match, the item is of the brahmic target
inline fn updateContextForBrahmicTarget(ctx: *Ctx, matched_text: []const u8, map: *const schema.TextToKramaMap, krama: []const i16) Error!bool {
    const to_script_data = ctx.to_script_data;
    const item: ?*const List = if (map.fallback_list_ref) |f|
        to_script_data.listAt(f)
    else if (krama.len > 0)
        to_script_data.listItemOfKrama(krama[0])
    else
        null;

    const typing_from_normal = ctx.typing_mode and ctx.from_script == .normal;
    const next_list: Next = if (typing_from_normal) map.next else null;
    // The halant typed by its own key (`.h`) is passed as the halant itself, so that the
    // cleanup does not add a second one after a vyanjana (k.h -> क्, not क््)
    const item_text = ctx_mod.contextTextOfMatch(to_script_data, krama, matched_text, ctx.brahmic_halant);
    const emits_ta_ext_superscript_tail = typing_from_normal and ctx.is_to_tamil_ext and krama.len > 0 and blk: {
        const last = helpers.lastCodepoint(to_script_data.kramaTextOrEmpty(krama[krama.len - 1])) orelse break :blk false;
        break :blk helpers.isTaExtSuperscriptTail(last.cp);
    };
    return ctx.prevContextCleanupExt(item_text, item, next_list, emits_ta_ext_superscript_tail);
}

/// The context update for a match with a krama, by the mode.
///
/// Returns `true` when the cleanup already wrote the item (as the mAtrA of the vyanjana before)
inline fn updateContextForMatch(ctx: *Ctx, matched_text: []const u8, map: *const schema.TextToKramaMap, krama: []const i16) Error!bool {
    return switch (ctx.mode) {
        .brahmic_to_other => {
            const item = sourceListItemOfMatch(ctx, map, krama);
            // A halant variant matched as a whole (Sinhala al-lakuna + ZWJ `්‍`) is passed as
            // the halant itself, so that the cleanup does not add an inherent vowel before it
            const item_text = ctx_mod.contextTextOfMatch(ctx.from_script_data, krama, matched_text, ctx.brahmic_halant);
            return ctx.prevContextCleanup(item_text, item, null);
        },
        .other_to_brahmic => updateContextForBrahmicTarget(ctx, matched_text, map, krama),
        .typing_to_other => ctx.prevContextCleanup(matched_text, null, map.next),
        .none => false,
    };
}

/// Emits the krama piece by piece, the rules that can apply inside a match see every piece of it,
/// not only the last: Romanized sh (स्ह) -> ස්‍හ with the Sinhala conjunct ZWJ, Sinhala ඟ (ङ्ग)
/// -> nga, or -> ंग with the anusvAra option
noinline fn emitKramaWithInMatchRules(ctx: *Ctx, krama: []const i16, match_start: usize) Error!void {
    const to_script_data = ctx.to_script_data;
    for (krama, 0..) |k, i| {
        if (k < 0) continue;
        const piece = to_script_data.kramaTextOrEmpty(k);
        try ctx.result.emit(piece);
        if (piece.len != 0 and i + 1 < krama.len) {
            const next_index: isize = @intCast(ctx.cursor.pos);
            try ctx.applyCustomTransRules(@intCast(match_start), next_index, krama[0 .. i + 1], krama[i + 1]);
        }
    }
}

/// A match with a krama (at least one entry is not `-1`): emitted directly
inline fn emitMatchKrama(ctx: *Ctx, matched_text: []const u8, map: *const schema.TextToKramaMap, krama: []const i16, match_start: usize) Error!void {
    const to_script_data = ctx.to_script_data;
    // prev-context bookkeeping
    const result_concat_status = try updateContextForMatch(ctx, matched_text, map, krama);
    if (!result_concat_status) {
        // Tamil-Extended output reorder (matra/halant after superscript)
        const to_halant = to_script_data.halant();
        if (to_halant != null and ctx.resultEndsWithTaExtSuperscript()) {
            try ctx.emitKramaAfterTaExtSuperscript(krama, to_halant.?);
        } else if (ctx.has_in_match_rules and krama.len > 1) {
            try emitKramaWithInMatchRules(ctx, krama, match_start);
        } else {
            try helpers.emitKramaPieces(&ctx.result, to_script_data, krama);
        }
    }
    if (ctx.custom_rules.len != 0) {
        const next_index: isize = @intCast(ctx.cursor.pos);
        try ctx.applyCustomTransRules(@intCast(match_start), next_index, krama, null);
    }
}

/// krama contains -1 entries: emit raw match (prefix-only entries like `c` of `ch` or `S` of `Sh`)
noinline fn emitPrefixOnlyMatch(ctx: *Ctx, matched_text: []const u8, next: Next) Error!void {
    // cleanup first, so a pending halant goes before the text (kc -> क्c)
    if (ctx.typing_mode) {
        _ = try ctx.prevContextCleanup(matched_text, null, next);
    } else if (ctx.mode != .none) {
        // like an unknown character (see Step 2), `kca` -> क्cअ
        _ = try ctx.prevContextCleanup(matched_text, null, null);
        ctx.prev_context.clear();
    }
    try ctx.result.emit(matched_text);
}

/// Writes the match of Step 1 and advances over it. The cursor is on the first character of the
/// match, `ch`.
///
/// Returns `false` when the entry has no krama of its own: its text is read in Step 2
inline fn emitMatch(ctx: *Ctx, match_index: usize, ch: u21, superscript_detached: bool) Error!bool {
    const to_script_data = ctx.to_script_data;
    const entry = &ctx.text_to_krama_map[match_index];
    const matched_text = entry.text;
    const map = &entry.map;
    const match_start = ctx.cursor.pos;
    // a match always starts at `ch`, so equal byte length means it is exactly `ch`
    const ch_len = std.unicode.utf8CodepointSequenceLength(ch) catch unreachable;
    const matched_char_count = if (matched_text.len == ch_len) 1 else helpers.codepointCount(matched_text);
    const matched_len_units = matched_char_count -
        ctx.taExtUnconsumedSuperscriptUnits(superscript_detached, matched_text, matched_char_count, map);
    ctx.cursor.advance(matched_len_units);

    if (ctx.use_typing_chars) if (map.custom_back_ref) |custom_back_ref| {
        if (custom_back_ref >= 0 and @as(usize, @intCast(custom_back_ref)) < to_script_data.custom_script_chars_arr.len) {
            const custom_item = &to_script_data.custom_script_chars_arr[@intCast(custom_back_ref)];
            const list_item = if (custom_item.list_ref) |li| to_script_data.listAt(li) else null;
            // cleanup first, so a pending halant goes before the custom character (kqq -> क्q,
            // k.qSha -> क्‍ष); custom characters are never svara/mAtrA, so cleanup never emits
            // them itself
            _ = try ctx.prevContextCleanup(matched_text, list_item, map.next);
            try ctx.result.emit(custom_item.text);
            return true;
        }
    };

    const krama = map.krama orelse return false;
    if (helpers.kramaHasOutput(krama)) {
        try emitMatchKrama(ctx, matched_text, map, krama, match_start);
        return true;
    }
    if (std.mem.indexOfScalar(i16, krama, -1) != null) {
        try emitPrefixOnlyMatch(ctx, matched_text, map.next);
        return true;
    }
    return false;
}

/// text not matched so ignore and return as it is
noinline fn emitUnknownChar(ctx: *Ctx, text: []const u8) Error!void {
    // A ZWJ / ZWNJ only changes how a Brahmic text is shown (a conjunct, half form or the eyelash
    // ra र‍्), it is not written in Normal / Romanized and does not end the syllable
    if (ctx.mode == .brahmic_to_other and (helpers.charEqStr(helpers.zwj, text) or helpers.charEqStr(helpers.zwnj, text))) return;
    if (ctx.mode != .none) {
        _ = try ctx.prevContextCleanup(text, null, null);
        ctx.prev_context.clear();
    }
    try ctx.result.emit(text);
}

/// The context update for the krama entry `index` read in Step 2, by the mode
inline fn updateContextForKramaChar(ctx: *Ctx, text: []const u8, index: usize, next: Next) Error!bool {
    switch (ctx.mode) {
        .brahmic_to_other => return ctx.prevContextCleanup(text, ctx.from_script_data.listItemOfKramaIndex(index), null),
        .other_to_brahmic => return ctx.prevContextCleanup(text, ctx.to_script_data.listItemOfKramaIndex(index), null),
        .typing_to_other => {
            // Typing into an `other` script: a key with no krama in the typing map (Romanized
            // `sh` / `ch`, prefixes of `shh` / `sh^` / `chh`) is resolved here. Pass its `next`
            // as in Step 1, so the context is kept while more keys can follow.
            _ = try ctx.prevContextCleanup(text, null, next);
            return false;
        },
        .none => return false,
    }
}

/// Step 2: Search in krama_text_arr
///
/// The cursor is already after the character `ch` (or after the match without krama,
/// `match_index`).
inline fn emitKramaChar(ctx: *Ctx, ch: u21, match_index: ?usize) Error!void {
    const from_script_data = ctx.from_script_data;
    const to_script_data = ctx.to_script_data;
    const item: ?*const schema.TextToKramaEntry = if (match_index) |i| &ctx.text_to_krama_map[i] else null;
    const char_to_search: []const u8 = if (item) |it|
        it.text
    else
        // pos - 1 as fallback consumed (advanced 1) the previous character
        ctx.cursor.peekAtStr(ctx.cursor.pos -| 1) orelse "";

    const idx = if (item == null)
        from_script_data.kramaIndexOfChar(ch) // faster: searching a codepoint
    else
        from_script_data.kramaIndexOfText(char_to_search);
    const index = idx orelse return emitUnknownChar(ctx, char_to_search);

    const result_concat_status = try updateContextForKramaChar(ctx, char_to_search, index, if (item) |it| it.map.next else null);
    if (!result_concat_status) {
        const to_halant = to_script_data.halant();
        if (to_halant != null and ctx.resultEndsWithTaExtSuperscript()) {
            try ctx.emitPieceAfterTaExtSuperscript(index, to_halant.?);
        } else {
            try ctx.result.emit(to_script_data.kramaTextOrEmpty(@intCast(index)));
        }
    }

    // (the start given to the rules is one character before the cursor, as it always was: for a
    // match of several characters without krama that is not the start of the match)
    if (ctx.custom_rules.len != 0) {
        const next_index: isize = @intCast(ctx.cursor.pos);
        const k: i16 = @intCast(index);
        try ctx.applyCustomTransRules(next_index - 1, next_index, &.{k}, null);
    }
}

// ---- the core ----

/// Transliterates `text` (shorter than 4 GiB; `error.InvalidUtf8` when it is not valid UTF-8)
/// into `out` (its contents are replaced). Returns the length of the previous context at the end (typing mode).
///
/// `trans_options` and `custom_rules` are the active options and their rules
/// (`resolveTransliterationRules`).
pub fn transliterateTextCore(
    gpa: Allocator,
    scratch: *Scratch,
    out: *std.ArrayList(u8),
    text_in: []const u8,
    from_script: Script,
    to_script: Script,
    from_script_data: *const ScriptData,
    to_script_data: *const ScriptData,
    trans_options: *const CustomOptions,
    rules: []const *const Rule,
    options: TransliterationFnOptions,
) CoreError!usize {
    // the steps are `inline fn`s (one loop, as the Rust crate's `#[inline(always)]`): each inline
    // call counts against the compile-time branch quota of this function
    @setEvalBranchQuota(20_000);
    var opts = options;
    // the custom options turn these on too (the typing context passes them as `opts`)
    opts.use_native_numerals = opts.use_native_numerals and !trans_options.normal_to_brahmic_keep_ascii_numerals;
    opts.include_inherent_vowel = opts.include_inherent_vowel or trans_options.normal_to_brahmic_include_inherent_vowel;
    // typing mode is only supported with Normal as the input (only called that way internally)
    std.debug.assert(!opts.typing_mode or from_script == .normal);

    var text = text_in;
    if (opts.typing_mode and from_script == .normal) {
        text = try helpers.applyTypingInputAliases(gpa, text, to_script, &scratch.alias, &scratch.alias_tmp);
    }
    text = try custom_rules.applyCustomReplaceRules(gpa, text, from_script_data, rules, .input, &scratch.replace_in);

    const mode: ContextMode = .of(from_script, from_script_data, to_script_data, opts.typing_mode);
    const track_result_pieces = rules.len != 0 or
        (to_script == .sinhala and trans_options.all_to_sinhala_use_conjunct_enabling_halant);
    // brahmic scripts usually use 3x more bytes
    const result_capacity = if (mode == .other_to_brahmic) text.len *| 3 else text.len;

    var ctx: Ctx = .init(
        mode,
        from_script,
        to_script,
        from_script_data,
        to_script_data,
        trans_options,
        rules,
        opts,
        try .init(gpa, text, &scratch.chars),
        try .init(gpa, out, &scratch.offsets, result_capacity, track_result_pieces),
    );

    const chars_len = ctx.cursor.charCount();
    while (ctx.cursor.pos < chars_len) {
        const text_index = ctx.cursor.pos;
        const ch = ctx.cursor.peek() orelse break;

        if (skipConsumedTaExtSuperscript(&ctx, text_index)) continue;
        if (try emitPassthroughChar(&ctx, ch, text_index)) continue;

        // Step 1: match text_to_krama_map / typing_text_to_krama_map
        const text_match = ctx.matchTextToKrama(ch, text_index);
        // a Tamil-Extended superscript read with the match is skipped when the cursor gets there
        if (text_match.superscript) |s| ctx.ta_ext_skip_index = @intCast(s.index);
        if (text_match.index) |match_index| {
            const detached = if (text_match.superscript) |s| s.detached else false;
            if (try emitMatch(&ctx, match_index, ch, detached)) continue;
        } else {
            ctx.cursor.advance(1);
        }

        // Step 2: Search in krama_text_arr
        try emitKramaChar(&ctx, ch, text_match.index);
    }
    // the inherent vowel / halant of a last vyanjana
    try ctx.flushPrevContext();
    const context_length = ctx.prev_context.length();

    if (rules.len != 0) {
        const replaced = try custom_rules.applyCustomReplaceRules(gpa, out.items, to_script_data, rules, .output, &scratch.replace_out);
        if (replaced.ptr != out.items.ptr) {
            out.clearRetainingCapacity();
            try out.appendSlice(gpa, replaced);
        }
    }
    return context_length;
}

// ---- options.rs ----

fn scriptTypeMatches(expected: schema.CustomOptionScriptType, data: *const ScriptData) bool {
    return switch (expected) {
        .all => true,
        .brahmic => data.isBrahmic(),
        .other => data.isOther(),
    };
}

fn nameIn(names: ?[]const []const u8, name: []const u8) bool {
    for (names orelse return false) |n| {
        if (std.mem.eql(u8, n, name)) return true;
    }
    return false;
}

/// The options of `input_options` that apply to the script pair.
pub fn getActiveCustomOptions(lipi_data: *const schema.LipiData, from_script_data: *const ScriptData, to_script_data: *const ScriptData, input_options: ?*const CustomOptions) CustomOptions {
    const input = input_options orelse return .{};
    var active: CustomOptions = .{};
    for (lipi_data.custom_options, 0..) |info, i| {
        const key: CustomOptions.Key = @fromBackingInt(@intCast(i));
        const from_matches = (if (info.from_script_type) |t| scriptTypeMatches(t, from_script_data) else false) or
            nameIn(info.from_script_name, from_script_data.script_name);
        if (!from_matches) continue;
        const to_matches = (if (info.to_script_type) |t| scriptTypeMatches(t, to_script_data) else false) or
            nameIn(info.to_script_name, to_script_data.script_name);
        if (to_matches) active.set(key, input.get(key));
    }
    return active;
}

/// Resolves the active options once and flattens the rules of the enabled ones into `rules`
/// (its contents are replaced). Returns the active options.
pub fn resolveTransliterationRules(
    gpa: Allocator,
    lipi_data: *const schema.LipiData,
    from_script_data: *const ScriptData,
    to_script_data: *const ScriptData,
    input_options: ?*const CustomOptions,
    rules: *std.ArrayList(*const Rule),
) Error!CustomOptions {
    rules.clearRetainingCapacity();
    // the common call has no custom options: nothing to scan
    if (input_options == null) return .{};
    const active = getActiveCustomOptions(lipi_data, from_script_data, to_script_data, input_options);
    for (&lipi_data.custom_options, 0..) |*info, i| {
        if (!active.get(@fromBackingInt(@intCast(i)))) continue;
        for (info.rules) |*r| try rules.append(gpa, r);
    }
    return active;
}
