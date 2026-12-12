//! Port of `transliterate/context.rs`: the state of a transliteration pass (`Ctx`) and the
//! previous context handling.

const std = @import("std");
const helpers = @import("helpers.zig");
const schema = @import("../script_data/schema.zig");
const ScriptData = schema.ScriptData;
const ListMeta = schema.ListMeta;
const MapTable = schema.MapTable;
const Rule = schema.Rule;
const Script = @import("../scripts.zig").Script;
const CustomOptions = @import("../custom_options.zig").CustomOptions;
const Error = helpers.Error;
const ResultStringBuilder = helpers.ResultStringBuilder;
const InputTextCursor = helpers.InputTextCursor;
const PrevContextBuilder = helpers.PrevContextBuilder;
const optEql = helpers.optEql;

pub const ContextMode = enum {
    none,
    brahmic_to_other,
    other_to_brahmic,
    typing_to_other,

    pub inline fn of(from_script: Script, from_script_data: *const ScriptData, to_script_data: *const ScriptData, typing_mode: bool) ContextMode {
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

pub const Ctx = struct {
    from_script: Script,
    to_script: Script,
    from_script_data: *const ScriptData,
    to_script_data: *const ScriptData,
    custom_rules: []const Rule,
    cursor: InputTextCursor,
    result: ResultStringBuilder,
    prev_context: PrevContextBuilder = .{},
    mode: ContextMode,
    brahmic_halant: ?[]const u8,
    brahmic_nuqta: ?[]const u8,
    typing_mode: bool,
    include_inherent_vowel: bool,
    use_native_numerals: bool,
    is_from_tamil_ext: bool,
    is_to_tamil_ext: bool,
    use_typing_chars: bool,
    use_typing_map: bool,
    lookup_data: *const ScriptData,
    text_to_krama_map: MapTable,
    from_is_other: bool,
    tilde_is_text: bool,
    om_only_at_word_start: bool,
    preserve_specific_chars: bool,
    has_in_match_rules: bool,
    sinhala_conjunct_halant: bool,
    ta_ext_skip_index: isize = -1,

    pub fn init(
        mode: ContextMode,
        from_script: Script,
        to_script: Script,
        from_script_data: *const ScriptData,
        to_script_data: *const ScriptData,
        trans_options: *const CustomOptions,
        custom_rules: []const Rule,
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
            if (switch (rule) {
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

    pub inline fn prevEndsWithVyanjana(ctx: *const Ctx) bool {
        return ctx.prev_context.endsWithVyanjana();
    }

    pub inline fn resultEndsWithTaExtSuperscript(ctx: *const Ctx) bool {
        return ctx.is_to_tamil_ext and helpers.isTaExtSuperscriptTail(ctx.result.lastChar());
    }

    fn emitHalant(ctx: *Ctx) Error!void {
        const brahmic_halant = ctx.brahmic_halant orelse return;
        const to_halant = ctx.to_script_data.halant() orelse return;
        const should_reorder = ctx.resultEndsWithTaExtSuperscript();
        try ctx.result.emitPiecesWithReorder(&.{brahmic_halant}, to_halant, should_reorder);
        if (ctx.sinhala_conjunct_halant) {
            const zwj: helpers.CharStr = comptime .init(helpers.zwj);
            try ctx.result.appendToLastPiece(zwj.slice());
        }
    }

    inline fn clearContextAfterMatra(ctx: *Ctx) void {
        ctx.prev_context.clearIfVyanjanaMatra();
    }

    fn emitPendingSchwa(ctx: *Ctx, item_text: ?[]const u8, item_meta: ListMeta) Error!void {
        const schwa_character = switch (ctx.to_script_data.kind) {
            .other => |o| o.schwa_character,
            .brahmic => return,
        };
        if (item_meta.kind != .matra and
            ctx.prevEndsWithVyanjana() and
            !optEql(item_text, ctx.brahmic_halant) and
            (ctx.brahmic_nuqta == null or !optEql(item_text, ctx.brahmic_nuqta)) and
            (!ctx.is_from_tamil_ext or
                optFirstCodepoint(item_text) != optFirstCodepoint(ctx.brahmic_halant)))
        {
            try ctx.result.emit(schwa_character);
        }
    }

    fn joinToPrevVyanjana(ctx: *Ctx, item_text: ?[]const u8, item_meta: ListMeta) Error!bool {
        const to_script_data = ctx.to_script_data;
        const prev_is_vyanjana = ctx.prev_context.lastIsVyanjana();
        if (prev_is_vyanjana and (item_meta.kind == .matra or item_meta.kind == .svara)) {
            const linked_matra: []const u8 = if (item_meta.kind == .svara)
                to_script_data.kramaTextOrEmpty(item_meta.matra_krama_idx)
            else
                item_text orelse "";
            const halant = to_script_data.halant() orelse return false;
            const should_reorder = ctx.resultEndsWithTaExtSuperscript();
            try ctx.result.emitPiecesWithReorder(&.{linked_matra}, halant, should_reorder);
            return true;
        }
        if ((!ctx.include_inherent_vowel and
            prev_is_vyanjana and
            item_meta.kind != .matra and
            !optEql(item_text, ctx.brahmic_halant)) or
            (ctx.include_inherent_vowel and
                item_meta.kind == .vyanjana and
                ctx.prevEndsWithVyanjana()))
        {
            try ctx.emitHalant();
        }
        return false;
    }

    fn updatePrevContext(ctx: *Ctx, item_text: ?[]const u8, item_meta: ListMeta, has_next: bool, emits_ta_ext_superscript_tail: bool) void {
        const is_nuqta = ctx.brahmic_nuqta != null and optEql(item_text, ctx.brahmic_nuqta);
        if (!ctx.typing_mode) {
            ctx.prev_context.push(item_text, item_meta.kind, is_nuqta);
            return;
        }
        if (!has_next and
            !(ctx.is_to_tamil_ext and
                (emits_ta_ext_superscript_tail or helpers.isTaExtSuperscriptTail(ctx.result.lastChar()))) and
            item_meta.kind != .vyanjana)
        {
            ctx.prev_context.clear();
            return;
        }
        ctx.prev_context.push(item_text, item_meta.kind, is_nuqta);
    }

    pub fn prevContextCleanup(ctx: *Ctx, item_text: ?[]const u8, item_meta: ListMeta, has_next: bool) Error!bool {
        return ctx.prevContextCleanupExt(item_text, item_meta, has_next, false);
    }

    pub fn prevContextCleanupExt(ctx: *Ctx, item_text: ?[]const u8, item_meta: ListMeta, has_next: bool, emits_ta_ext_superscript_tail: bool) Error!bool {
        if (item_meta.kind == .anya) ctx.clearContextAfterMatra();
        var result_str_concat_status = false;
        switch (ctx.mode) {
            .brahmic_to_other => try ctx.emitPendingSchwa(item_text, item_meta),
            .other_to_brahmic => result_str_concat_status = try ctx.joinToPrevVyanjana(item_text, item_meta),
            .typing_to_other, .none => {},
        }
        ctx.updatePrevContext(item_text, item_meta, has_next, emits_ta_ext_superscript_tail);
        return result_str_concat_status;
    }

    pub fn flushPrevContext(ctx: *Ctx) Error!void {
        if (ctx.mode == .none) return;
        ctx.clearContextAfterMatra();
        switch (ctx.mode) {
            .brahmic_to_other => try ctx.emitPendingSchwa(null, ListMeta.empty),
            .other_to_brahmic => _ = try ctx.joinToPrevVyanjana(null, ListMeta.empty),
            .typing_to_other, .none => {},
        }
    }
};

inline fn optFirstCodepoint(s: ?[]const u8) ?u21 {
    return helpers.firstCodepoint(s orelse return null);
}

pub inline fn contextTextOfMatch(script_data: *const ScriptData, krama: []const i16, matched_text: []const u8, halant: ?[]const u8) []const u8 {
    if (halant) |h| {
        if (krama.len == 1 and script_data.kramaIsHalant(krama[0])) return h;
    }
    return matched_text;
}
