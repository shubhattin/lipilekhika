//! Port of `transliterate/helpers.rs`: the output builder, the context window, the input
//! cursor and small helpers.
//!
//! Memory: the builder and the cursor use buffers given to them (reused between calls, see
//! `Scratch`). A slice returned by `ResultStringBuilder.lastPiece` / `peekAt` points into its
//! buffer: it is only valid until the next call that changes the builder, so it is never passed
//! back into a call that writes to it (copy it first).

const std = @import("std");
const Allocator = std.mem.Allocator;
const schema = @import("../script_data/schema.zig");
const ScriptData = schema.ScriptData;
const List = schema.List;
const Script = @import("../scripts.zig").Script;
const alphabetic = @import("../generated/alphabetic.zig");

pub const Error = Allocator.Error;

// ---- UTF-8 ----

/// Length of the UTF-8 sequence starting with `first` (the input is valid UTF-8).
pub inline fn seqLen(first: u8) u3 {
    if (first < 0x80) return 1;
    if (first < 0xE0) return 2;
    if (first < 0xF0) return 3;
    return 4;
}

/// Decodes the codepoint at the start of valid UTF-8 `s` (`s.len >= seqLen(s[0])`).
pub inline fn decodeAt(s: []const u8) u21 {
    const b0 = s[0];
    return switch (seqLen(b0)) {
        1 => b0,
        2 => (@as(u21, b0 & 0x1F) << 6) | (s[1] & 0x3F),
        3 => (@as(u21, b0 & 0x0F) << 12) | (@as(u21, s[1] & 0x3F) << 6) | (s[2] & 0x3F),
        else => (@as(u21, b0 & 0x07) << 18) | (@as(u21, s[1] & 0x3F) << 12) | (@as(u21, s[2] & 0x3F) << 6) | (s[3] & 0x3F),
    };
}

/// The last codepoint of valid UTF-8 `s`, and its byte length.
pub fn lastCodepoint(s: []const u8) ?struct { cp: u21, len: usize } {
    if (s.len == 0) return null;
    var i = s.len - 1;
    while (i > 0 and s[i] & 0xC0 == 0x80) i -= 1;
    return .{ .cp = decodeAt(s[i..]), .len = s.len - i };
}

/// The first codepoint of valid UTF-8 `s`.
pub inline fn firstCodepoint(s: []const u8) ?u21 {
    return if (s.len == 0) null else decodeAt(s);
}

/// The number of codepoints of valid UTF-8 `s`.
pub fn codepointCount(s: []const u8) usize {
    var n: usize = 0;
    for (s) |b| n += @intFromBool(b & 0xC0 != 0x80);
    return n;
}

/// A codepoint encoded as UTF-8, in a stack buffer.
pub const CharStr = struct {
    buf: [4]u8,
    len: u3,

    /// `c` must be a valid codepoint (not a surrogate, at most U+10FFFF): the codepoints of the
    /// library come from valid UTF-8 or the script data.
    pub inline fn init(c: u21) CharStr {
        return initChecked(c) orelse unreachable;
    }
    /// `null` for a surrogate or a value above U+10FFFF.
    pub inline fn initChecked(c: u21) ?CharStr {
        var s: CharStr = .{ .buf = undefined, .len = 0 };
        s.len = std.unicode.utf8Encode(c, &s.buf) catch return null;
        return s;
    }
    pub inline fn slice(s: *const CharStr) []const u8 {
        return s.buf[0..s.len];
    }
};

/// Compare a codepoint with a string.
pub inline fn charEqStr(c: u21, s: []const u8) bool {
    const cs: CharStr = .init(c);
    return std.mem.eql(u8, cs.slice(), s);
}

/// A short text built on the stack (match texts: a few map keys long). Lookups of a text that did
/// not fit find nothing: it is longer than every key.
pub const SmallText = struct {
    buf: [capacity]u8 = undefined,
    len: usize = 0,
    overflow: bool = false,

    pub const capacity = 128;

    pub fn init(parts: []const []const u8) SmallText {
        var t: SmallText = .{};
        for (parts) |p| t.append(p);
        return t;
    }
    pub fn append(t: *SmallText, s: []const u8) void {
        if (t.len + s.len > capacity) {
            t.overflow = true;
            return;
        }
        @memcpy(t.buf[t.len..][0..s.len], s);
        t.len += s.len;
    }
    pub fn appendChar(t: *SmallText, c: u21) void {
        const cs: CharStr = .init(c);
        t.append(cs.slice());
    }
    /// Removes the last codepoint.
    pub fn pop(t: *SmallText) void {
        const last = lastCodepoint(t.buf[0..t.len]) orelse return;
        t.len -= last.len;
    }
    /// The text, `null` when it did not fit.
    pub inline fn get(t: *const SmallText) ?[]const u8 {
        return if (t.overflow) null else t.buf[0..t.len];
    }
};

// ---- ScriptData helpers ----

/// Match a sequence of krama items against the pieces of the result before `anchor_index`
/// (negative: from the end). Returns the number of pieces matched (`prev.len`), or `null`.
pub fn matchPrevKramaSequence(data: *const ScriptData, result: *const ResultStringBuilder, anchor_index: isize, prev: []const i16) ?usize {
    for (0..prev.len) |i| {
        const expected = prev[prev.len - 1 - i];
        const info = result.peekAt(anchor_index - @as(isize, @intCast(i))) orelse return null;
        const got = data.kramaIndexOfText(info) orelse return null;
        if (expected < 0 or got != @as(usize, @intCast(expected))) return null;
    }
    return prev.len;
}

// ---- constants and small checks ----

pub const tamil_extended_superscript_numbers = [_]u21{ '²', '³', '⁴' };

pub inline fn isTaExtSuperscriptTail(ch: ?u21) bool {
    const c = ch orelse return false;
    return c == '²' or c == '³' or c == '⁴';
}

pub const vedic_svaras = [_]u21{ '॒', '॑', '᳚', '᳛' };

pub inline fn isVedicSvaraTail(ch: ?u21) bool {
    const c = ch orelse return false;
    return c == '॒' or c == '॑' or c == '᳚' or c == '᳛';
}

pub inline fn isScriptTamilExt(script: Script) bool {
    return script == .tamil_extended;
}

/// ZERO WIDTH JOINER: asks for a conjunct / half form, eg. क्‍ष (shown as the half क्)
pub const zwj: u21 = 0x200D;
/// ZERO WIDTH NON-JOINER: asks for no conjunct, eg. क्‌ष (shown with the visible halant)
pub const zwnj: u21 = 0x200C;

/// A Combining Diacritical Mark (U+0300 - U+036F), the marks of decomposed Latin letters
/// (ā as a + U+0304, ḥ as h + U+0323)
pub inline fn isLatinCombiningMark(c: u21) bool {
    return c >= 0x0300 and c <= 0x036F;
}

/// The Unicode `Alphabetic` property (Rust's `char::is_alphabetic`).
pub fn isAlphabetic(c: u21) bool {
    if (c < 0x80) return std.ascii.isAlphabetic(@intCast(c));
    const ranges = &alphabetic.ranges;
    var lo: usize = 0;
    var hi: usize = ranges.len;
    while (lo < hi) {
        const mid = lo + (hi - lo) / 2;
        if (c < ranges[mid][0]) {
            hi = mid;
        } else if (c > ranges[mid][1]) {
            lo = mid + 1;
        } else return true;
    }
    return false;
}

/// A char of a word: a letter (Unicode `Alphabetic`) or a Latin combining mark
pub fn isWordChar(c: u21) bool {
    return isAlphabetic(c) or isLatinCombiningMark(c);
}

/// The krama index of ॐ (`AUM`, the first krama key)
pub const om_krama_index: i16 = 0;

/// The standard romanization schemes
pub inline fn isStandardScheme(script: Script) bool {
    return switch (script) {
        .slp1, .harvard_kyoto, .itrans, .iast => true,
        else => false,
    };
}

/// These characters are copied as they are (they are not looked up in the script data)
pub inline fn isSkipChar(c: u21) bool {
    return switch (c) {
        ' ', '\n', '\r', '\t', ',', '~', '!', '@', '?', '%' => true,
        else => false,
    };
}

/// `true` if any krama index is not `-1` (the krama writes something in the target script)
pub inline fn kramaHasOutput(krama: []const i16) bool {
    for (krama) |k| if (k != -1) return true;
    return false;
}

/// A krama that is read as a whole: not empty, and no `-1` (prefix only) entry
pub inline fn isFullyReadKrama(krama: ?[]const i16) bool {
    const k = krama orelse return false;
    return k.len != 0 and std.mem.indexOfScalar(i16, k, -1) == null;
}

/// Emit the target-script text of each krama index (negative/missing entries produce nothing)
pub inline fn emitKramaPieces(result: *ResultStringBuilder, to_script_data: *const ScriptData, krama: []const i16) Error!void {
    for (krama) |k| {
        if (k >= 0) try result.emit(to_script_data.kramaTextOrEmpty(k));
    }
}

// ---- typing aliases ----

const vedic_svaras_typing_symbols = [_][]const u8{ "_", "'''", "''", "'" };
const vedic_svaras_normal_symbols = [_][]const u8{ "↓", "↑↑↑", "↑↑", "↑" };

/// Typing alias rules: Vedic svara input in Tamil-Extended.
///
/// `x` -> `kSh` (क्ष) is a key in the typing data of each script, so that its `k` does not join
/// the key before it. Normal has no typing data, there it is replaced in the input.
///
/// Returns `text` itself, or the replaced text in `out` (its old contents are discarded).
pub fn applyTypingInputAliases(gpa: Allocator, text: []const u8, to_script: Script, out: *std.ArrayList(u8), tmp: *std.ArrayList(u8)) Error![]const u8 {
    if (text.len == 0) return text;
    const needs_x = to_script == .normal and std.mem.indexOfScalar(u8, text, 'x') != null;
    const needs_vedic = isScriptTamilExt(to_script) and for (vedic_svaras_typing_symbols) |s| {
        if (std.mem.indexOf(u8, text, s) != null) break true;
    } else false;
    if (!needs_x and !needs_vedic) return text;

    out.clearRetainingCapacity();
    if (needs_x) {
        try replaceAll(gpa, out, text, "x", "kSh");
    } else {
        try out.appendSlice(gpa, text);
    }
    if (needs_vedic) {
        for (vedic_svaras_typing_symbols, vedic_svaras_normal_symbols) |symbol, normal| {
            if (std.mem.indexOf(u8, out.items, symbol) == null) continue;
            tmp.clearRetainingCapacity();
            try replaceAll(gpa, tmp, out.items, symbol, normal);
            std.mem.swap(std.ArrayList(u8), out, tmp);
        }
    }
    return out.items;
}

/// Appends `text` to `out` with every (non-overlapping, left to right) `needle` replaced.
pub fn replaceAll(gpa: Allocator, out: *std.ArrayList(u8), text: []const u8, needle: []const u8, replacement: []const u8) Error!void {
    std.debug.assert(needle.len != 0);
    var start: usize = 0;
    while (std.mem.indexOfPos(u8, text, start, needle)) |i| {
        try out.appendSlice(gpa, text[start..i]);
        try out.appendSlice(gpa, replacement);
        start = i + needle.len;
    }
    try out.appendSlice(gpa, text[start..]);
}

// ---- ResultStringBuilder ----

/// The output: a contiguous buffer, with the start of each "piece" (each emitted text) when a
/// custom rule can rewrite earlier output.
pub const ResultStringBuilder = struct {
    gpa: Allocator,
    /// The output (owned by the caller: the builder only appends to it and truncates it, so on
    /// an error the caller's list is still valid and holds the partial output).
    buf: *std.ArrayList(u8),
    /// Byte offsets of the start of each piece within `buf`.
    offsets: *std.ArrayList(u32),
    /// Most transliterations only append to the output: the offsets are only kept when a rule
    /// can rewrite earlier output.
    track_pieces: bool,

    /// Clears `buf` and `offsets` (their allocations are reused).
    pub fn init(gpa: Allocator, buf: *std.ArrayList(u8), offsets: *std.ArrayList(u32), capacity: usize, track_pieces: bool) Error!ResultStringBuilder {
        buf.clearRetainingCapacity();
        offsets.clearRetainingCapacity();
        try buf.ensureTotalCapacity(gpa, capacity);
        if (track_pieces) try offsets.ensureTotalCapacity(gpa, capacity / 3);
        return .{ .gpa = gpa, .buf = buf, .offsets = offsets, .track_pieces = track_pieces };
    }

    inline fn pushOffset(r: *ResultStringBuilder) Error!void {
        if (r.track_pieces) try r.offsets.append(r.gpa, @intCast(r.buf.items.len));
    }

    pub inline fn emit(r: *ResultStringBuilder, text: []const u8) Error!void {
        if (text.len == 0) return;
        try r.pushOffset();
        try r.buf.appendSlice(r.gpa, text);
    }

    pub fn emitChar(r: *ResultStringBuilder, c: u21) Error!void {
        try r.pushOffset();
        const cs: CharStr = .init(c);
        try r.buf.appendSlice(r.gpa, cs.slice());
    }

    pub fn emitPieces(r: *ResultStringBuilder, pieces: []const []const u8) Error!void {
        for (pieces) |p| try r.emit(p);
    }

    /// The text of the piece `i`.
    inline fn piece(r: *const ResultStringBuilder, i: usize) []const u8 {
        const start = r.offsets.items[i];
        const end = if (i + 1 < r.offsets.items.len) r.offsets.items[i + 1] else r.buf.items.len;
        return r.buf.items[start..end];
    }

    /// The last piece (only valid until the builder is changed).
    pub fn lastPiece(r: *const ResultStringBuilder) ?[]const u8 {
        if (r.offsets.items.len == 0) return null;
        return r.piece(r.offsets.items.len - 1);
    }

    pub fn lastChar(r: *const ResultStringBuilder) ?u21 {
        const last = lastCodepoint(r.buf.items) orelse return null;
        return last.cp;
    }

    pub fn popLastChar(r: *ResultStringBuilder) ?u21 {
        const last = lastCodepoint(r.buf.items) orelse return null;
        r.buf.items.len -= last.len;
        // if popping made the last piece empty, remove its offset
        if (r.offsets.getLastOrNull()) |last_off| {
            if (last_off >= r.buf.items.len and last_off > 0) _ = r.offsets.pop();
        }
        return last.cp;
    }

    /// Replaces the last `count` pieces with the non-empty texts of the krama indexes
    /// `replace_with` of `data`, followed by `tail` (copied before the buffer is changed, so it
    /// may point into the builder).
    pub fn rewriteTailKrama(r: *ResultStringBuilder, count: usize, data: *const ScriptData, replace_with: []const i16, tail: ?[]const u8) Error!void {
        var tail_copy: SmallText = .{};
        var tail_heap: ?[]u8 = null;
        defer if (tail_heap) |t| r.gpa.free(t);
        const tail_text: []const u8 = if (tail) |t| blk: {
            tail_copy.append(t);
            if (tail_copy.get()) |c| break :blk c;
            tail_heap = try r.gpa.dupe(u8, t);
            break :blk tail_heap.?;
        } else "";

        r.truncatePieces(count);
        for (replace_with) |k| try r.pushPiece(data.kramaTextOrEmpty(k));
        try r.pushPiece(tail_text);
    }

    /// Replaces the last `count` pieces with `text` (which must not point into the builder).
    pub fn rewriteTailText(r: *ResultStringBuilder, count: usize, text: []const u8) Error!void {
        r.truncatePieces(count);
        try r.pushPiece(text);
    }

    fn truncatePieces(r: *ResultStringBuilder, count: usize) void {
        const piece_count = r.offsets.items.len;
        const start = piece_count -| count;
        const buf_start = if (start < piece_count) r.offsets.items[start] else r.buf.items.len;
        r.buf.items.len = buf_start;
        r.offsets.items.len = start;
    }

    inline fn pushPiece(r: *ResultStringBuilder, p: []const u8) Error!void {
        if (p.len == 0) return;
        try r.offsets.append(r.gpa, @intCast(r.buf.items.len));
        try r.buf.appendSlice(r.gpa, p);
    }

    pub fn withLastCharMovedAfter(r: *ResultStringBuilder, before_pieces: []const []const u8, after_pieces: []const []const u8) Error!void {
        const ch = r.popLastChar();
        try r.emitPieces(before_pieces);
        if (ch) |c| try r.emitChar(c);
        try r.emitPieces(after_pieces);
    }

    fn pieceIndex(r: *const ResultStringBuilder, index: isize) ?usize {
        const len: isize = @intCast(r.offsets.items.len);
        if (len == 0) return null;
        var i = index;
        if (i < 0) {
            i += len;
            if (i < 0) return null;
        } else if (i >= len) return null;
        return @intCast(i);
    }

    /// The piece at `index` (negative: from the end), only valid until the builder is changed.
    pub fn peekAt(r: *const ResultStringBuilder, index: isize) ?[]const u8 {
        return r.piece(r.pieceIndex(index) orelse return null);
    }

    /// Appends `text` to the last piece (the Rust crate's `rewrite_at(-1, last_piece + text)`).
    pub fn appendToLastPiece(r: *ResultStringBuilder, text: []const u8) Error!void {
        if (r.offsets.items.len == 0) return;
        try r.buf.appendSlice(r.gpa, text);
    }

    /// Emits `pieces`, or with `should_reorder` puts them before the last character (a
    /// Tamil-Extended superscript); a halant at the start of the first piece goes before it, the
    /// rest after it.
    pub fn emitPiecesWithReorder(r: *ResultStringBuilder, pieces: []const []const u8, halant: []const u8, should_reorder: bool) Error!void {
        if (pieces.len == 0) return;
        if (!should_reorder) return r.emitPieces(pieces);

        const first_piece = pieces[0];
        if (std.mem.startsWith(u8, first_piece, halant)) {
            const rest_first = first_piece[halant.len..];
            const ch = r.popLastChar();
            try r.emit(halant);
            if (ch) |c| try r.emitChar(c);
            try r.emit(rest_first);
            try r.emitPieces(pieces[1..]);
        } else {
            try r.withLastCharMovedAfter(pieces, &.{});
        }
    }
};

// ---- PrevContextBuilder ----

pub const prev_context_max_len = 3;

pub const PrevContextEntry = struct {
    text: ?[]const u8 = null,
    kind: ?List.Kind = null,
};

/// The last `prev_context_max_len` items read (their text and type), on the stack.
///
/// The texts point into the input or the script data, never into the output.
pub const PrevContextBuilder = struct {
    arr: [prev_context_max_len]PrevContextEntry = @splat(.{}),
    len: usize = 0,

    pub inline fn clear(p: *PrevContextBuilder) void {
        p.len = 0;
    }

    pub inline fn length(p: *const PrevContextBuilder) usize {
        return p.len;
    }

    inline fn at(p: *const PrevContextBuilder, i: isize) ?*const PrevContextEntry {
        const len: isize = @intCast(p.len);
        const idx = if (i < 0) i + len else i;
        if (idx < 0 or idx >= len) return null;
        return &p.arr[@intCast(idx)];
    }

    pub inline fn typeAt(p: *const PrevContextBuilder, i: isize) ?List.Kind {
        const e = p.at(i) orelse return null;
        return e.kind;
    }

    pub inline fn textAt(p: *const PrevContextBuilder, i: isize) ?[]const u8 {
        const e = p.at(i) orelse return null;
        return e.text;
    }

    pub inline fn isTypeAt(p: *const PrevContextBuilder, i: isize, kind: List.Kind) bool {
        return p.typeAt(i) == kind;
    }

    /// Push a new context item, enforcing the max length and skipping empty/`null` text.
    pub inline fn push(p: *PrevContextBuilder, text: ?[]const u8, list: ?*const List) void {
        const t = text orelse return;
        if (t.len == 0) return;
        const entry: PrevContextEntry = .{ .text = t, .kind = if (list) |l| l.kind() else null };
        if (p.len == prev_context_max_len) {
            p.arr[0] = p.arr[1];
            p.arr[1] = p.arr[2];
            p.arr[prev_context_max_len - 1] = entry;
        } else {
            p.arr[p.len] = entry;
            p.len += 1;
        }
    }
};

/// Two optional texts are equal (both `null`, or the same text).
pub inline fn optEql(a: ?[]const u8, b: ?[]const u8) bool {
    if (a) |x| {
        const y = b orelse return false;
        return std.mem.eql(u8, x, y);
    }
    return b == null;
}

// ---- InputTextCursor ----

pub const CharEntry = struct {
    ch: u21,
    /// byte offset in the text
    off: u32,
};

/// The input as codepoints with their byte offsets, for indexed access.
pub const InputTextCursor = struct {
    /// One entry per codepoint, and a trailing `('\0', text.len)` sentinel (so the character at
    /// `charCount()` reads as `'\0'`, as in the Rust crate).
    chars: []const CharEntry,
    text: []const u8,
    pos: usize = 0,

    /// Fills `buf` (its contents are discarded) with the char table of `text` (valid UTF-8,
    /// shorter than 4 GiB).
    pub fn init(gpa: Allocator, text: []const u8, buf: *std.ArrayList(CharEntry)) Error!InputTextCursor {
        buf.clearRetainingCapacity();
        // text.len is an upper bound of the codepoint count
        try buf.ensureTotalCapacity(gpa, text.len + 1);
        var i: usize = 0;
        while (i < text.len) {
            buf.appendAssumeCapacity(.{ .ch = decodeAt(text[i..]), .off = @intCast(i) });
            i += seqLen(text[i]);
        }
        buf.appendAssumeCapacity(.{ .ch = 0, .off = @intCast(text.len) });
        return .{ .chars = buf.items, .text = text };
    }

    pub inline fn charCount(c: *const InputTextCursor) usize {
        return c.chars.len - 1;
    }

    /// The codepoint at `index` (`'\0'` at `charCount()`, `null` after it).
    pub inline fn peekAt(c: *const InputTextCursor, index: usize) ?u21 {
        return if (index < c.chars.len) c.chars[index].ch else null;
    }

    pub inline fn peek(c: *const InputTextCursor) ?u21 {
        return c.peekAt(c.pos);
    }

    /// The text of the codepoint at `index`.
    pub inline fn peekAtStr(c: *const InputTextCursor, index: usize) ?[]const u8 {
        if (index + 1 >= c.chars.len) return null;
        return c.text[c.chars[index].off..c.chars[index + 1].off];
    }

    pub inline fn advance(c: *InputTextCursor, units: usize) void {
        c.pos += units;
    }

    /// The text of the codepoints `start..end`.
    pub inline fn slice(c: *const InputTextCursor, start: usize, end: usize) ?[]const u8 {
        if (start > end or end > c.charCount()) return null;
        return c.text[c.chars[start].off..c.chars[end].off];
    }
};

const testing = std.testing;

test "input cursor keeps the UTF-8 boundaries" {
    var buf: std.ArrayList(CharEntry) = .empty;
    defer buf.deinit(testing.allocator);
    const c: InputTextCursor = try .init(testing.allocator, "aक𑀓", &buf);
    try testing.expectEqual(3, c.charCount());
    try testing.expectEqual('a', c.peekAt(0));
    try testing.expectEqual('क', c.peekAt(1));
    try testing.expectEqual('𑀓', c.peekAt(2));
    try testing.expectEqual(0, c.peekAt(3));
    try testing.expectEqual(null, c.peekAt(4));
    try testing.expectEqualStrings("क", c.peekAtStr(1).?);
    try testing.expectEqualStrings("aक𑀓", c.slice(0, 3).?);
    try testing.expectEqualStrings("क𑀓", c.slice(1, 3).?);
    try testing.expectEqualStrings("", c.slice(2, 2).?);
    try testing.expectEqual(null, c.slice(1, 0));
    try testing.expectEqual(null, c.slice(0, 4));

    const empty: InputTextCursor = try .init(testing.allocator, "", &buf);
    try testing.expectEqual(0, empty.charCount());
    try testing.expectEqual(0, empty.peek());
    try testing.expectEqual(null, empty.peekAtStr(0));
    try testing.expectEqualStrings("", empty.slice(0, 0).?);
}

test "result builder pieces" {
    const gpa = testing.allocator;
    var buf: std.ArrayList(u8) = .empty;
    defer buf.deinit(gpa);
    var offsets: std.ArrayList(u32) = .empty;
    defer offsets.deinit(gpa);
    var r: ResultStringBuilder = try .init(gpa, &buf, &offsets, 4, true);
    try r.emit("क");
    try r.emit("");
    try r.emit("्");
    try r.emitChar('ष');
    try testing.expectEqualStrings("क्ष", r.buf.items);
    try testing.expectEqualStrings("ष", r.lastPiece().?);
    try testing.expectEqualStrings("क", r.peekAt(-3).?);
    try testing.expectEqual(null, r.peekAt(-4));
    try testing.expectEqual(null, r.peekAt(3));
    try testing.expectEqual('ष', r.popLastChar());
    try testing.expectEqualStrings("्", r.lastPiece().?);
    try r.appendToLastPiece("\u{200D}");
    try testing.expectEqualStrings("क्\u{200D}", r.buf.items);
    try r.rewriteTailText(2, "ख");
    try testing.expectEqualStrings("ख", r.buf.items);
    try testing.expectEqual(1, r.offsets.items.len);
}

test "alphabetic" {
    try testing.expect(isAlphabetic('a'));
    try testing.expect(isAlphabetic('क'));
    try testing.expect(isAlphabetic('ā'));
    try testing.expect(!isAlphabetic('1'));
    try testing.expect(!isAlphabetic(' '));
    try testing.expect(!isAlphabetic('।'));
    try testing.expect(isWordChar(0x0304));
}

test "typing aliases" {
    const gpa = testing.allocator;
    var out: std.ArrayList(u8) = .empty;
    defer out.deinit(gpa);
    var tmp: std.ArrayList(u8) = .empty;
    defer tmp.deinit(gpa);
    const same = "kaa";
    try testing.expectEqual(same.ptr, (try applyTypingInputAliases(gpa, same, .normal, &out, &tmp)).ptr);
    try testing.expectEqualStrings("kShaa", try applyTypingInputAliases(gpa, "xaa", .normal, &out, &tmp));
    try testing.expectEqualStrings("xaa", try applyTypingInputAliases(gpa, "xaa", .devanagari, &out, &tmp));
    try testing.expectEqualStrings("ka↑↑↑a↓", try applyTypingInputAliases(gpa, "ka'''a_", .tamil_extended, &out, &tmp));
}
