//! Port of `transliterate/context.rs`: the state of a transliteration pass (`Ctx`) and the
//! previous context handling.
//!
//! The other steps (`matcher.zig`, `tamil_ext.zig`, `custom_rules.zig`, `core.zig`) are free
//! functions taking `*Ctx`, aliased here as methods.

const std = @import("std");
const helpers = @import("helpers.zig");
const schema = @import("../script_data/schema.zig");
const ScriptData = schema.ScriptData;
const List = schema.List;
const Rule = schema.Rule;
const Script = @import("../scripts.zig").Script;
const CustomOptions = @import("../custom_options.zig").CustomOptions;
const Error = helpers.Error;
const ResultStringBuilder = helpers.ResultStringBuilder;
const InputTextCursor = helpers.InputTextCursor;
const PrevContextBuilder = helpers.PrevContextBuilder;
const optEql = helpers.optEql;

/// How the previous context (`prev_context`) is used, from the types of the two scripts.
/// It is in use in every mode but `none`.
pub const ContextMode = enum {
    /// brahmic -> brahmic, or other -> other without typing: no context
    none,
    /// the inherent vowel (schwa) is written after a vyanjana
    brahmic_to_other,
    /// a vowel after a vyanjana is its mAtrA, a vyanjana without a vowel takes the halant
    other_to_brahmic,
    /// typing (`Normal`) into an `other` script: only the length of the context is used
    typing_to_other,

    pub fn of(from_script: Script, from_script_data: *const ScriptData, to_script_data: *const ScriptData, typing_mode: bool) ContextMode {
        if (from_script_data.isBrahmic() and to_script_data.isOther()) return .brahmic_to_other;
        if (from_script_data.isOther() and to_script_data.isBrahmic()) return .other_to_brahmic;
        if (to_script_data.isOther() and typing_mode and from_script == .normal) return .typing_to_other;
        return .none;
    }
};

pub const TransliterationFnOptions = struct {
    typing_mode: bool = false,
    use_native_numerals: bool = true,
    include_inherent_vowel: bool = false,
};

/// The keys that can follow an item (typing mode keeps the context while more can follow).
pub const Next = ?[]const []const u8;

/// Everything a transliteration call works with: the data, the options resolved once, and the
/// state of the pass over the input. Created once per call and only used through a pointer (it
/// is never copied after `init`).
pub const Ctx = struct {
    from_script: Script,
    to_script: Script,
    from_script_data: *const ScriptData,
    to_script_data: *const ScriptData,
    custom_rules: []const *const Rule,
    cursor: InputTextCursor,
    result: ResultStringBuilder,
    /// The last items read (their text in the input and the type of the brahmic script)
    prev_context: PrevContextBuilder = .{},
    mode: ContextMode,
    /// halant of the brahmic script of the pair
    brahmic_halant: ?[]const u8,
    /// nuqta of the brahmic script of the pair, `null` if it has none (or no brahmic side)
    brahmic_nuqta: ?[]const u8,
    typing_mode: bool,
    include_inherent_vowel: bool,
    use_native_numerals: bool,
    is_from_tamil_ext: bool,
    is_to_tamil_ext: bool,
    /// typing mode, or the `normal_to_all:use_typing_chars` option
    use_typing_chars: bool,
    /// the typing map of the target script is used (`Normal` as the input)
    use_typing_map: bool,
    /// the script data whose (typing) text to krama map is looked up
    lookup_data: *const ScriptData,
    /// The map whose indices the lookups (`textToKramaMapIndex`, ...) return
    text_to_krama_map: []const schema.TextToKramaEntry,
    from_is_other: bool,
    /// `~` is a letter in some romanization schemes (Harvard-Kyoto candrabindu, ITRANS `~N`),
    /// there it is read instead of skipped
    tilde_is_text: bool,
    /// Between two romanizations, one of them a standard scheme, ॐ is read only at the start of
    /// a word.
    om_only_at_word_start: bool,
    /// the `all_to_normal:preserve_specific_chars` option, to `Normal`
    preserve_specific_chars: bool,
    /// `direct_replace` and input side `replace_prev_krama_keys` rules are applied after every
    /// piece of a match
    has_in_match_rules: bool,
    /// the `all_to_sinhala:use_conjunct_enabling_halant` option, to `Sinhala`
    sinhala_conjunct_halant: bool,
    /// Index of a Tamil-Extended superscript that was read with the match before it, to be
    /// skipped when the cursor gets there. `-1` if none.
    ta_ext_skip_index: isize = -1,

    /// `opts` with the custom options that turn them on already applied
    pub fn init(
        mode: ContextMode,
        from_script: Script,
        to_script: Script,
        from_script_data: *const ScriptData,
        to_script_data: *const ScriptData,
        trans_options: *const CustomOptions,
        custom_rules: []const *const Rule,
        opts: TransliterationFnOptions,
        cursor: InputTextCursor,
        result: ResultStringBuilder,
    ) Ctx {
        var brahmic_halant: ?[]const u8 = null;
        var brahmic_nuqta: ?[]const u8 = null;
        switch (from_script_data.kind) {
            .brahmic => |b| if (to_script_data.isOther()) {
                brahmic_halant = b.halant;
                brahmic_nuqta = b.nuqta;
            },
            .other => switch (to_script_data.kind) {
                .brahmic => |b| {
                    brahmic_halant = b.halant;
                    brahmic_nuqta = b.nuqta;
                },
                .other => {},
            },
        }

        const use_typing_chars = opts.typing_mode or trans_options.normal_to_all_use_typing_chars;
        const use_typing_map = use_typing_chars and from_script == .normal;
        const lookup_data = if (use_typing_map) to_script_data else from_script_data;
        const text_to_krama_map = if (use_typing_map) to_script_data.typing_text_to_krama_map else from_script_data.text_to_krama_map;
        var has_in_match_rules = false;
        for (custom_rules) |rule| {
            if (switch (rule.*) {
                .direct_replace => |r| r.use_replace != true,
                .replace_prev_krama_keys => |r| r.use_replace != true and r.check_in != .output,
            }) has_in_match_rules = true;
        }

        return .{
            .from_script = from_script,
            .to_script = to_script,
            .from_script_data = from_script_data,
            .to_script_data = to_script_data,
            .custom_rules = custom_rules,
            .cursor = cursor,
            .result = result,
            .mode = mode,
            .brahmic_halant = brahmic_halant,
            .brahmic_nuqta = brahmic_nuqta,
            .typing_mode = opts.typing_mode,
            .include_inherent_vowel = opts.include_inherent_vowel,
            .use_native_numerals = opts.use_native_numerals,
            .is_from_tamil_ext = helpers.isScriptTamilExt(from_script),
            .is_to_tamil_ext = helpers.isScriptTamilExt(to_script),
            .use_typing_chars = use_typing_chars,
            .use_typing_map = use_typing_map,
            .lookup_data = lookup_data,
            .text_to_krama_map = text_to_krama_map,
            .from_is_other = from_script_data.isOther(),
            .tilde_is_text = lookup_data.textToKramaMapCharIndex('~', use_typing_map) != null or
                from_script_data.kramaIndexOfChar('~') != null,
            .om_only_at_word_start = from_script_data.isOther() and to_script_data.isOther() and
                (helpers.isStandardScheme(from_script) or helpers.isStandardScheme(to_script)),
            .preserve_specific_chars = trans_options.all_to_normal_preserve_specific_chars and to_script == .normal,
            .has_in_match_rules = has_in_match_rules,
            .sinhala_conjunct_halant = to_script == .sinhala and trans_options.all_to_sinhala_use_conjunct_enabling_halant,
        };
    }

    // ---- the other steps, as methods ----
    const matcher = @import("matcher.zig");
    const tamil_ext = @import("tamil_ext.zig");
    const custom_rules_mod = @import("custom_rules.zig");

    pub const matchTextToKrama = matcher.matchTextToKrama;
    pub const taExtMatchWithSuperscript = tamil_ext.taExtMatchWithSuperscript;
    pub const taExtSplitBeforeHalantMatra = tamil_ext.taExtSplitBeforeHalantMatra;
    pub const taExtUnconsumedSuperscriptUnits = tamil_ext.taExtUnconsumedSuperscriptUnits;
    pub const emitKramaAfterTaExtSuperscript = tamil_ext.emitKramaAfterTaExtSuperscript;
    pub const emitPieceAfterTaExtSuperscript = tamil_ext.emitPieceAfterTaExtSuperscript;
    pub const applyCustomTransRules = custom_rules_mod.applyCustomTransRules;

    // ---- context.rs ----

    /// The last context item is a vyanjana, or a vyanjana + nuqta
    pub inline fn prevEndsWithVyanjana(ctx: *const Ctx) bool {
        return ctx.prev_context.isTypeAt(-1, .vyanjana) or
            (ctx.brahmic_nuqta != null and
                ctx.prev_context.isTypeAt(-2, .vyanjana) and
                optEql(ctx.prev_context.textAt(-1), ctx.brahmic_nuqta));
    }

    /// The result ends with a Tamil-Extended superscript (a mAtrA, halant or Vedic svara written
    /// next goes before it)
    pub inline fn resultEndsWithTaExtSuperscript(ctx: *const Ctx) bool {
        return ctx.is_to_tamil_ext and helpers.isTaExtSuperscriptTail(ctx.result.lastChar());
    }

    /// Emits the (skipped) halant in other -> brahmic conversion
    inline fn emitHalant(ctx: *Ctx) Error!void {
        const brahmic_halant = ctx.brahmic_halant orelse return;
        const to_halant = ctx.to_script_data.halant() orelse return;
        const should_reorder = ctx.resultEndsWithTaExtSuperscript();
        try ctx.result.emitPiecesWithReorder(&.{brahmic_halant}, to_halant, should_reorder);
        if (ctx.sinhala_conjunct_halant) {
            const zwj: helpers.CharStr = comptime .init(helpers.zwj);
            try ctx.result.appendToLastPiece(zwj.slice());
        }
    }

    /// vyanjana (+ nuqta) + mAtrA in the context: the syllable is complete, an `anya` after it
    /// starts with an empty context
    inline fn clearContextAfterMatra(ctx: *Ctx) void {
        const p = &ctx.prev_context;
        if ((ctx.brahmic_nuqta != null and
            p.isTypeAt(-3, .vyanjana) and
            optEql(p.textAt(-2), ctx.brahmic_nuqta) and
            p.isTypeAt(-1, .matra)) or
            (p.isTypeAt(-2, .vyanjana) and p.isTypeAt(-1, .matra)))
        {
            p.clear();
        }
    }

    /// brahmic -> other: the inherent vowel of the vyanjana before the item, when the item is
    /// not its mAtrA or halant
    inline fn emitPendingSchwa(ctx: *Ctx, item_text: ?[]const u8, item_type: ?*const List) Error!void {
        const schwa_character = switch (ctx.to_script_data.kind) {
            .other => |o| o.schwa_character,
            .brahmic => return,
        };
        if (!(item_type != null and item_type.?.isMatra()) and
            ctx.prevEndsWithVyanjana() and
            !optEql(item_text, ctx.brahmic_halant) and
            (ctx.brahmic_nuqta == null or !optEql(item_text, ctx.brahmic_nuqta)) and
            (!ctx.is_from_tamil_ext or
                optFirstCodepoint(item_text) != optFirstCodepoint(ctx.brahmic_halant)))
        {
            try ctx.result.emit(schwa_character);
        }
    }

    /// other -> brahmic: a vowel after a vyanjana is written as its mAtrA, else the vyanjana
    /// takes the halant.
    ///
    /// Returns `true` when the item (the mAtrA) was written to the result here
    inline fn joinToPrevVyanjana(ctx: *Ctx, item_text: ?[]const u8, item_type: ?*const List) Error!bool {
        const to_script_data = ctx.to_script_data;
        const prev_is_vyanjana = ctx.prev_context.isTypeAt(-1, .vyanjana);
        if (prev_is_vyanjana and item_type != null and (item_type.?.isMatra() or item_type.?.isSvara())) {
            const linked_matra: []const u8 = switch (item_type.?.*) {
                .svara => |s| to_script_data.kramaTextOrEmpty(if (s.matra_krama_ref.len > 0) s.matra_krama_ref[0] else -1),
                else => item_text orelse "",
            };
            const halant = to_script_data.halant() orelse return false;
            const should_reorder = ctx.resultEndsWithTaExtSuperscript();
            try ctx.result.emitPiecesWithReorder(&.{linked_matra}, halant, should_reorder);
            return true;
        }
        if (
        // default transliteration behavior (without schwa deletion)
        (!ctx.include_inherent_vowel and
            prev_is_vyanjana and
            !(item_type != null and item_type.?.isMatra()) and
            !optEql(item_text, ctx.brahmic_halant)) or
            // if to include inherent vowel then check when to add that skipped halant
            (ctx.include_inherent_vowel and
                item_type != null and item_type.?.isVyanjana() and
                ctx.prevEndsWithVyanjana()))
        {
            try ctx.emitHalant();
        }
        return false;
    }

    /// The typing mode context clear, then the item is added to the context
    inline fn updatePrevContext(ctx: *Ctx, item_text: ?[]const u8, item_type: ?*const List, next: Next, emits_ta_ext_superscript_tail: bool) void {
        if (!ctx.typing_mode) {
            ctx.prev_context.push(item_text, item_type);
            return;
        }
        // custom typing mode context clear logic
        // only clear context if there are no next characters
        if ((next == null or next.?.len == 0) and
            // the case below is to enable typing of _, ' (Vedic svara chihnas too)
            !(ctx.is_to_tamil_ext and
                (emits_ta_ext_superscript_tail or helpers.isTaExtSuperscriptTail(ctx.result.lastChar()))) and
            // do not clear the context only if case where the current added element is a vyanjana
            !(item_type != null and item_type.?.isVyanjana()))
        {
            ctx.prev_context.clear();
            return;
        }
        ctx.prev_context.push(item_text, item_type);
    }

    /// Called before an item is written: writes what the context still owes (the inherent vowel,
    /// the halant, or the item itself as a mAtrA), then adds the item to the context.
    ///
    /// Returns `true` when the current write already handled concatenation/reordering.
    pub inline fn prevContextCleanup(ctx: *Ctx, item_text: ?[]const u8, item_type: ?*const List, next: Next) Error!bool {
        return ctx.prevContextCleanupExt(item_text, item_type, next, false);
    }

    /// `prevContextCleanup` with `emits_ta_ext_superscript_tail`: the text of the current item
    /// (emitted after this call) ends with a Tamil-Extended superscript, eg `RR` -> `ரூ²`.
    pub inline fn prevContextCleanupExt(ctx: *Ctx, item_text: ?[]const u8, item_type: ?*const List, next: Next, emits_ta_ext_superscript_tail: bool) Error!bool {
        if (item_type != null and item_type.?.isAnya()) ctx.clearContextAfterMatra();
        var result_str_concat_status = false;
        switch (ctx.mode) {
            .brahmic_to_other => try ctx.emitPendingSchwa(item_text, item_type),
            .other_to_brahmic => result_str_concat_status = try ctx.joinToPrevVyanjana(item_text, item_type),
            .typing_to_other, .none => {},
        }
        ctx.updatePrevContext(item_text, item_type, next, emits_ta_ext_superscript_tail);
        return result_str_concat_status;
    }

    /// After the last character: the inherent vowel / halant still owed to a trailing vyanjana.
    /// Nothing is added to the context.
    pub fn flushPrevContext(ctx: *Ctx) Error!void {
        if (ctx.mode == .none) return;
        ctx.clearContextAfterMatra();
        switch (ctx.mode) {
            .brahmic_to_other => try ctx.emitPendingSchwa(null, null),
            .other_to_brahmic => _ = try ctx.joinToPrevVyanjana(null, null),
            .typing_to_other, .none => {},
        }
    }
};

inline fn optFirstCodepoint(s: ?[]const u8) ?u21 {
    return helpers.firstCodepoint(s orelse return null);
}

/// The text of a match as it is stored in the context: a match which is the halant (a halant
/// variant matched as a whole, or the halant typed by its own key) is stored as the halant itself
pub inline fn contextTextOfMatch(script_data: *const ScriptData, krama: []const i16, matched_text: []const u8, halant: ?[]const u8) []const u8 {
    if (halant) |h| {
        if (krama.len == 1 and std.mem.eql(u8, script_data.kramaTextOrEmpty(krama[0]), h)) return h;
    }
    return matched_text;
}
