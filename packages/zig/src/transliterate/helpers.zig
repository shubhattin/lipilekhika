//! Port of `transliterate/helpers.rs`: the output builder, packed shift-register context window,
//! fast output writer, input cursor, UTF-8 decoders, and small helpers.

const std = @import("std");
const builtin = @import("builtin");
const Allocator = std.mem.Allocator;
const schema = @import("../script_data/schema.zig");
const ScriptData = schema.ScriptData;
const ListKindTag = schema.ListKindTag;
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

pub const DecodedChar = struct { cp: u21, len: u3 };

/// Unchecked UTF-8 decoder for inputs already validated as UTF-8 (e.g. `TypingContext.curr_input`).
pub inline fn decodeUnchecked(bytes: []const u8, pos: usize) DecodedChar {
    const b0 = bytes[pos];
    if (b0 < 0x80) {
        @branchHint(.likely);
        return .{ .cp = b0, .len = 1 };
    }
    if (b0 < 0xE0) {
        const b1 = bytes[pos + 1];
        return .{ .cp = (@as(u21, b0 & 0x1F) << 6) | (b1 & 0x3F), .len = 2 };
    }
    if (b0 < 0xF0) {
        const b1 = bytes[pos + 1];
        const b2 = bytes[pos + 2];
        return .{ .cp = (@as(u21, b0 & 0x0F) << 12) | (@as(u21, b1 & 0x3F) << 6) | (b2 & 0x3F), .len = 3 };
    }
    const b1 = bytes[pos + 1];
    const b2 = bytes[pos + 2];
    const b3 = bytes[pos + 3];
    return .{
        .cp = (@as(u21, b0 & 0x07) << 18) | (@as(u21, b1 & 0x3F) << 12) | (@as(u21, b2 & 0x3F) << 6) | (b3 & 0x3F),
        .len = 4,
    };
}

/// Decodes a non-ASCII codepoint at `text[i]`, validating UTF-8.
noinline fn decodeNonAsciiChecked(text: []const u8, i: usize) error{InvalidUtf8}!DecodedChar {
    const b0 = text[i];
    const rest = text.len - i;
    if (b0 >= 0xC2 and b0 <= 0xDF) {
        if (rest < 2 or (text[i + 1] & 0xC0) != 0x80) return error.InvalidUtf8;
        return .{ .cp = (@as(u21, b0 & 0x1F) << 6) | (text[i + 1] & 0x3F), .len = 2 };
    }
    if (b0 >= 0xE0 and b0 <= 0xEF) {
        if (rest < 3) return error.InvalidUtf8;
        const b1 = text[i + 1];
        const lo: u8 = if (b0 == 0xE0) 0xA0 else 0x80;
        const hi: u8 = if (b0 == 0xED) 0x9F else 0xBF;
        if (b1 < lo or b1 > hi or (text[i + 2] & 0xC0) != 0x80) return error.InvalidUtf8;
        return .{ .cp = (@as(u21, b0 & 0x0F) << 12) | (@as(u21, b1 & 0x3F) << 6) | (text[i + 2] & 0x3F), .len = 3 };
    }
    if (b0 >= 0xF0 and b0 <= 0xF4) {
        if (rest < 4) return error.InvalidUtf8;
        const b1 = text[i + 1];
        const lo: u8 = if (b0 == 0xF0) 0x90 else 0x80;
        const hi: u8 = if (b0 == 0xF4) 0x8F else 0xBF;
        if (b1 < lo or b1 > hi or (text[i + 2] & 0xC0) != 0x80 or (text[i + 3] & 0xC0) != 0x80) return error.InvalidUtf8;
        return .{
            .cp = (@as(u21, b0 & 0x07) << 18) | (@as(u21, b1 & 0x3F) << 12) | (@as(u21, text[i + 2] & 0x3F) << 6) | (text[i + 3] & 0x3F),
            .len = 4,
        };
    }
    return error.InvalidUtf8;
}

/// Decodes the codepoint at `text[i]`, checking it is valid UTF-8.
pub inline fn decodeChecked(text: []const u8, i: usize) error{InvalidUtf8}!DecodedChar {
    const b0 = text[i];
    if (b0 < 0x80) return .{ .cp = b0, .len = 1 };
    return decodeNonAsciiChecked(text, i);
}

/// Fast UTF-8 decoder specialized for Brahmic scripts (U+0800..U+0FFF all start with `0xE0`,
/// covering Devanagari, Bengali, Gujarati, Gurmukhi, Odia, Tamil, Telugu, Kannada, Malayalam,
/// Sinhala): validates inline in 2 bitmasks and 1 shift+OR on the hot path.
pub inline fn decodeCheckedBrahmic(text: []const u8, i: usize) error{InvalidUtf8}!DecodedChar {
    const b0 = text[i];
    if (b0 == 0xE0) {
        @branchHint(.likely);
        if (i + 2 >= text.len) return error.InvalidUtf8;
        const b1 = text[i + 1];
        const b2 = text[i + 2];
        if ((b1 & 0xE0) != 0xA0 or (b2 & 0xC0) != 0x80) return error.InvalidUtf8;
        return .{ .cp = (@as(u21, b1 & 0x3F) << 6) | (b2 & 0x3F), .len = 3 };
    }
    if (b0 < 0x80) return .{ .cp = b0, .len = 1 };
    return decodeNonAsciiChecked(text, i);
}

/// Fast UTF-8 decoder specialized for ASCII-heavy inputs (Other -> Brahmic, typing).
pub inline fn decodeFastAscii(comptime trusted_utf8: bool, text: []const u8, i: usize) error{InvalidUtf8}!DecodedChar {
    if (trusted_utf8) return decodeUnchecked(text, i);
    const b0 = text[i];
    if (b0 < 0x80) {
        @branchHint(.likely);
        return .{ .cp = b0, .len = 1 };
    }
    return decodeNonAsciiChecked(text, i);
}

test "decodeChecked and decodeCheckedBrahmic agree with std.unicode on every 1 to 4 byte start" {
    const seconds = [_]u8{ 0x00, 0x7F, 0x80, 0x8F, 0x90, 0x9F, 0xA0, 0xBF, 0xC0, 0xFF };
    for (0..256) |b0| for (seconds) |b1| for ([_]u8{ 0x80, 0xBF, 0x41 }) |b2| for ([_]u8{ 0x80, 0xBF, 0x41 }) |b3| {
        const bytes = [_]u8{ @intCast(b0), b1, b2, b3 };
        for (1..5) |len| {
            const s = bytes[0..len];
            const want: ?u21 = blk: {
                const l = std.unicode.utf8ByteSequenceLength(s[0]) catch break :blk null;
                if (l > s.len) break :blk null;
                break :blk std.unicode.utf8Decode(s[0..l]) catch null;
            };
            const got1: ?u21 = if (decodeChecked(s, 0)) |d| d.cp else |_| null;
            const got2: ?u21 = if (decodeCheckedBrahmic(s, 0)) |d| d.cp else |_| null;
            try std.testing.expectEqual(want, got1);
            try std.testing.expectEqual(want, got2);
        }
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

    pub inline fn init(c: u21) CharStr {
        return initChecked(c) orelse unreachable;
    }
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
    return schema.eqlStr(cs.slice(), s);
}

/// A short text built on the stack (match texts: a few map keys long).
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
    pub fn pop(t: *SmallText) void {
        const last = lastCodepoint(t.buf[0..t.len]) orelse return;
        t.len -= last.len;
    }
    pub inline fn get(t: *const SmallText) ?[]const u8 {
        return if (t.overflow) null else t.buf[0..t.len];
    }
};

// ---- Fast register-resident output writer ----

const RawBuf = struct { ptr: [*]u8, cap: usize };

noinline fn growArrayList(gpa: Allocator, list: *std.ArrayList(u8), cur_len: usize, need: usize, stack_ptr: ?[*]u8) Error!RawBuf {
    @branchHint(.cold);
    if (stack_ptr) |sp| {
        if (list.items.ptr == sp) {
            const new_cap = @max(list.capacity *| 2, cur_len +| need);
            var fresh: std.ArrayList(u8) = .empty;
            try fresh.ensureTotalCapacity(gpa, new_cap);
            @memcpy(fresh.items.ptr[0..cur_len], sp[0..cur_len]);
            fresh.items.len = cur_len;
            list.* = fresh;
            return .{ .ptr = list.items.ptr, .cap = list.capacity };
        }
    }
    list.items.len = cur_len;
    try list.ensureUnusedCapacity(gpa, need);
    return .{ .ptr = list.items.ptr, .cap = list.capacity };
}

noinline fn pushSliceArrayList(gpa: Allocator, list: *std.ArrayList(u8), cur_len: usize, s: []const u8, stack_ptr: ?[*]u8) Error!struct { ptr: [*]u8, len: usize, cap: usize } {
    @branchHint(.cold);
    if (stack_ptr) |sp| {
        if (list.items.ptr == sp) {
            const new_cap = @max(list.capacity *| 2, cur_len +| s.len +| 16);
            var fresh: std.ArrayList(u8) = .empty;
            try fresh.ensureTotalCapacity(gpa, new_cap);
            @memcpy(fresh.items.ptr[0..cur_len], sp[0..cur_len]);
            @memcpy(fresh.items.ptr[cur_len..][0..s.len], s);
            fresh.items.len = cur_len + s.len;
            list.* = fresh;
            return .{ .ptr = list.items.ptr, .len = list.items.len, .cap = list.capacity };
        }
    }
    list.items.len = cur_len;
    try list.appendSlice(gpa, s);
    return .{ .ptr = list.items.ptr, .len = list.items.len, .cap = list.capacity };
}

/// Register-resident output cursor backed by `*std.ArrayList(u8)` (or an initial stack slice
/// that promotes seamlessly to `gpa` on overflow).
/// Never passes `*FastOut` to any `noinline` function so LLVM keeps `ptr`, `len`, `cap` in CPU
/// registers across the entire hot loop with zero stack spills.
pub const FastOut = struct {
    ptr: [*]u8,
    len: usize,
    cap: usize,
    list: *std.ArrayList(u8),
    gpa: Allocator,
    stack_ptr: ?[*]u8 = null,

    pub inline fn init(gpa: Allocator, list: *std.ArrayList(u8), initial_cap: usize) Error!FastOut {
        list.clearRetainingCapacity();
        if (list.capacity < initial_cap) {
            try list.ensureTotalCapacity(gpa, initial_cap);
        }
        return .{
            .ptr = list.items.ptr,
            .len = 0,
            .cap = list.capacity,
            .list = list,
            .gpa = gpa,
        };
    }

    /// Initializes `FastOut` backed directly by a stack slice (zero allocator calls unless output
    /// overflows `stack_buf.len`, in which case `grow` allocates a fresh heap buffer and never
    /// frees `stack_buf`). Caller checks `list.items.ptr != stack_buf.ptr` before `list.deinit`.
    pub inline fn initStack(gpa: Allocator, list: *std.ArrayList(u8), stack_buf: []u8) FastOut {
        list.* = .initBuffer(stack_buf);
        return .{
            .ptr = stack_buf.ptr,
            .len = 0,
            .cap = stack_buf.len,
            .list = list,
            .gpa = gpa,
            .stack_ptr = stack_buf.ptr,
        };
    }

    /// Initializes `FastOut` appending to an already-populated `list` starting at `start_len`
    /// (used by checkpointed incremental typing).
    pub inline fn initAt(gpa: Allocator, list: *std.ArrayList(u8), start_len: usize, extra_cap: usize) Error!FastOut {
        list.items.len = start_len;
        if (list.capacity < start_len +| extra_cap) {
            try list.ensureTotalCapacity(gpa, start_len +| extra_cap);
        }
        return .{
            .ptr = list.items.ptr,
            .len = start_len,
            .cap = list.capacity,
            .list = list,
            .gpa = gpa,
        };
    }

    pub inline fn finish(o: *FastOut) void {
        o.list.items.len = o.len;
    }

    inline fn grow(o: *FastOut, need: usize) Error!void {
        const res = try growArrayList(o.gpa, o.list, o.len, need, o.stack_ptr);
        o.ptr = res.ptr;
        o.cap = res.cap;
    }

    /// Branchless 8-byte unaligned load + store of a `KramaMeta` text from the NUL-padded
    /// `krama_text_blob` (covers 99.5%+ of all krama emissions in 4 instructions).
    pub inline fn pushKramaMeta(o: *FastOut, blob: [*]const u8, meta: schema.KramaMeta) Error!void {
        const n: usize = meta.text_len;
        if (n <= 8 and o.cap - o.len >= 8) {
            @branchHint(.likely);
            const word = std.mem.readInt(u64, (blob + meta.text_offset)[0..8], .little);
            std.mem.writeInt(u64, (o.ptr + o.len)[0..8], word, .little);
            o.len += n;
            return;
        }
        if (n == 0) return;
        const res = try pushSliceArrayList(o.gpa, o.list, o.len, blob[meta.text_offset..][0..n], o.stack_ptr);
        o.ptr = res.ptr;
        o.len = res.len;
        o.cap = res.cap;
    }

    pub inline fn pushKramaIndex(o: *FastOut, to_data: *const ScriptData, idx: usize) Error!void {
        if (idx < to_data.krama_meta.len) {
            try o.pushKramaMeta(to_data.krama_text_blob.ptr, to_data.krama_meta[idx]);
        }
    }

    pub inline fn pushByte(o: *FastOut, b: u8) Error!void {
        if (o.len >= o.cap) try o.grow(16);
        o.ptr[o.len] = b;
        o.len += 1;
    }

    pub inline fn pushStrSmall(o: *FastOut, s: []const u8) Error!void {
        const n = s.len;
        if (n == 0) return;
        if (builtin.mode == .small) {
            if (o.cap - o.len >= n) {
                @memcpy((o.ptr + o.len)[0..n], s);
                o.len += n;
                return;
            }
        } else if (n <= 16 and o.cap - o.len >= n) {
            @branchHint(.likely);
            const dst = o.ptr + o.len;
            const src = s.ptr;
            if (n >= 8) {
                const head = std.mem.readInt(u64, src[0..8], .little);
                const tail = std.mem.readInt(u64, src[n - 8 ..][0..8], .little);
                std.mem.writeInt(u64, dst[0..8], head, .little);
                std.mem.writeInt(u64, dst[n - 8 ..][0..8], tail, .little);
            } else if (n >= 4) {
                const head = std.mem.readInt(u32, src[0..4], .little);
                const tail = std.mem.readInt(u32, src[n - 4 ..][0..4], .little);
                std.mem.writeInt(u32, dst[0..4], head, .little);
                std.mem.writeInt(u32, dst[n - 4 ..][0..4], tail, .little);
            } else {
                dst[0] = src[0];
                dst[n / 2] = src[n / 2];
                dst[n - 1] = src[n - 1];
            }
            o.len += n;
            return;
        }
        const res = try pushSliceArrayList(o.gpa, o.list, o.len, s, o.stack_ptr);
        o.ptr = res.ptr;
        o.len = res.len;
        o.cap = res.cap;
    }
};

/// Fast word-wise common-prefix byte length of `a` and `b` (8 bytes per step via `u64` XOR + `@ctz`).
pub inline fn commonPrefixBytes(a: []const u8, b: []const u8) usize {
    const min_len = @min(a.len, b.len);
    var i: usize = 0;
    while (i + 8 <= min_len) : (i += 8) {
        const diff = std.mem.readInt(u64, a.ptr[i..][0..8], .little) ^ std.mem.readInt(u64, b.ptr[i..][0..8], .little);
        if (diff != 0) return i + (@ctz(diff) >> 3);
    }
    while (i < min_len and a.ptr[i] == b.ptr[i]) : (i += 1) {}
    return i;
}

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

/// `list.appendSlice(gpa, s)` for 1 to 16 byte pieces: two overlapping fixed-size moves.
pub fn appendSmall(gpa: Allocator, list: *std.ArrayList(u8), s: []const u8) Error!void {
    const len = s.len;
    if (len == 0 or len > 16) return list.appendSlice(gpa, s);
    try list.ensureUnusedCapacity(gpa, len);
    const dst = list.items.ptr + list.items.len;
    const src = s.ptr;
    if (len >= 8) {
        const head = std.mem.readInt(u64, src[0..8], .little);
        const tail = std.mem.readInt(u64, src[len - 8 ..][0..8], .little);
        std.mem.writeInt(u64, dst[0..8], head, .little);
        std.mem.writeInt(u64, dst[len - 8 ..][0..8], tail, .little);
    } else if (len >= 4) {
        const head = std.mem.readInt(u32, src[0..4], .little);
        const tail = std.mem.readInt(u32, src[len - 4 ..][0..4], .little);
        std.mem.writeInt(u32, dst[0..4], head, .little);
        std.mem.writeInt(u32, dst[len - 4 ..][0..4], tail, .little);
    } else {
        dst[0] = src[0];
        dst[len / 2] = src[len / 2];
        dst[len - 1] = src[len - 1];
    }
    list.items.len += len;
}

// ---- ResultStringBuilder ----

pub const ResultStringBuilder = struct {
    gpa: Allocator,
    buf: *std.ArrayList(u8),
    offsets: *std.ArrayList(u32),
    track_pieces: bool,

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

    pub fn emit(r: *ResultStringBuilder, text: []const u8) Error!void {
        if (text.len == 0) return;
        try r.pushOffset();
        try appendSmall(r.gpa, r.buf, text);
    }

    pub fn emitChar(r: *ResultStringBuilder, c: u21) Error!void {
        try r.pushOffset();
        const cs: CharStr = .init(c);
        try appendSmall(r.gpa, r.buf, cs.slice());
    }

    pub fn emitPieces(r: *ResultStringBuilder, pieces: []const []const u8) Error!void {
        for (pieces) |p| try r.emit(p);
    }

    inline fn piece(r: *const ResultStringBuilder, i: usize) []const u8 {
        const start = r.offsets.items[i];
        const end = if (i + 1 < r.offsets.items.len) r.offsets.items[i + 1] else r.buf.items.len;
        return r.buf.items[start..end];
    }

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
        if (r.offsets.getLastOrNull()) |last_off| {
            if (last_off >= r.buf.items.len and last_off > 0) _ = r.offsets.pop();
        }
        return last.cp;
    }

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

    pub fn peekAt(r: *const ResultStringBuilder, index: isize) ?[]const u8 {
        return r.piece(r.pieceIndex(index) orelse return null);
    }

    pub fn appendToLastPiece(r: *ResultStringBuilder, text: []const u8) Error!void {
        if (r.offsets.items.len == 0) return;
        try r.buf.appendSlice(r.gpa, text);
    }

    pub inline fn emitPiecesWithReorder(r: *ResultStringBuilder, pieces: []const []const u8, halant: []const u8, should_reorder: bool) Error!void {
        if (pieces.len == 0) return;
        if (!should_reorder) {
            for (pieces) |p| try r.emit(p);
            return;
        }
        return r.emitPiecesReordered(pieces, halant);
    }

    noinline fn emitPiecesReordered(r: *ResultStringBuilder, pieces: []const []const u8, halant: []const u8) Error!void {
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

// ---- PrevContextBuilder (packed 3-byte shift register) ----

pub const prev_context_max_len: usize = 3;

const kind_mask: u32 = 0x0F;
const vyanjana_tag: u32 = @backingInt(ListKindTag.vyanjana);
const matra_tag: u32 = @backingInt(ListKindTag.matra);
const nuqta_bit: u32 = 0x10;

/// Fixed-size sliding window over the last 3 context items, packed into a 3-byte shift
/// register (`state`: lowest byte = -1, byte 1 = -2, byte 2 = -3). Stays in one CPU register.
pub const PrevContextBuilder = struct {
    state: u32 = 0,
    len: u8 = 0,

    pub inline fn clear(p: *PrevContextBuilder) void {
        p.state = 0;
        p.len = 0;
    }

    pub inline fn length(p: *const PrevContextBuilder) usize {
        return p.len;
    }

    pub inline fn lastIsVyanjana(p: *const PrevContextBuilder) bool {
        return (p.state & kind_mask) == vyanjana_tag;
    }

    pub inline fn endsWithVyanjana(p: *const PrevContextBuilder) bool {
        const s = p.state;
        return (s & kind_mask) == vyanjana_tag or
            (s & ((kind_mask << 8) | nuqta_bit)) == ((vyanjana_tag << 8) | nuqta_bit);
    }

    pub inline fn clearIfVyanjanaMatra(p: *PrevContextBuilder) void {
        const s = p.state;
        if ((s & ((kind_mask << 8) | kind_mask)) == ((vyanjana_tag << 8) | matra_tag) or
            (s & ((kind_mask << 16) | (nuqta_bit << 8) | kind_mask)) == ((vyanjana_tag << 16) | (nuqta_bit << 8) | matra_tag))
        {
            p.clear();
        }
    }

    pub inline fn push(p: *PrevContextBuilder, text: ?[]const u8, kind: ListKindTag, is_nuqta: bool) void {
        const t = text orelse return;
        if (t.len == 0) return;
        const tag: u32 = @backingInt(kind) | (@as(u32, @intFromBool(is_nuqta)) << 4);
        p.state = ((p.state << 8) & 0x00FF_FFFF) | tag;
        if (p.len < prev_context_max_len) p.len += 1;
    }
};

/// Two optional texts are equal (both `null`, or the same text).
pub inline fn optEql(a: ?[]const u8, b: ?[]const u8) bool {
    if (a) |x| {
        const y = b orelse return false;
        return schema.eqlStr(x, y);
    }
    return b == null;
}

// ---- InputTextCursor ----

pub const CharEntry = struct {
    ch: u21,
    off: u32,
};

pub const InputTextCursor = struct {
    chars: []const CharEntry,
    text: []const u8,
    pos: usize = 0,

    pub fn init(gpa: Allocator, text: []const u8, buf: *std.ArrayList(CharEntry)) (Error || error{InvalidUtf8})!InputTextCursor {
        buf.clearRetainingCapacity();
        try buf.ensureTotalCapacity(gpa, text.len + 1);
        const out = buf.items.ptr;
        var n: usize = 0;
        var i: usize = 0;
        const chunk = 16;
        while (i < text.len) {
            const b0 = text[i];
            if (b0 >= 0x80) {
                const d = try decodeChecked(text, i);
                out[n] = .{ .ch = d.cp, .off = @intCast(i) };
                n += 1;
                i += d.len;
                continue;
            }
            while (i + chunk <= text.len) {
                const v: @Vector(chunk, u8) = text[i..][0..chunk].*;
                if (@reduce(.Or, v >= @as(@Vector(chunk, u8), @splat(0x80)))) break;
                inline for (0..chunk) |k| out[n + k] = .{ .ch = text[i + k], .off = @intCast(i + k) };
                n += chunk;
                i += chunk;
            }
            if (i < text.len and text[i] < 0x80) {
                out[n] = .{ .ch = text[i], .off = @intCast(i) };
                n += 1;
                i += 1;
            }
        }
        out[n] = .{ .ch = 0, .off = @intCast(text.len) };
        buf.items.len = n + 1;
        return .{ .chars = buf.items, .text = text };
    }

    pub inline fn charCount(c: *const InputTextCursor) usize {
        return c.chars.len - 1;
    }

    pub inline fn peekAt(c: *const InputTextCursor, index: usize) ?u21 {
        return if (index < c.chars.len) c.chars[index].ch else null;
    }

    pub inline fn peek(c: *const InputTextCursor) ?u21 {
        return c.peekAt(c.pos);
    }

    pub inline fn peekAtStr(c: *const InputTextCursor, index: usize) ?[]const u8 {
        if (index + 1 >= c.chars.len) return null;
        return c.text[c.chars[index].off..c.chars[index + 1].off];
    }

    pub inline fn advance(c: *InputTextCursor, units: usize) void {
        c.pos += units;
    }

    pub inline fn slice(c: *const InputTextCursor, start: usize, end: usize) ?[]const u8 {
        if (start > end or end > c.charCount()) return null;
        return c.text[c.chars[start].off..c.chars[end].off];
    }
};

const testing = std.testing;

test "appendSmall is appendSlice for every length" {
    const gpa = testing.allocator;
    const source = "aक𑀓bखc²de॑fgहijklmnopqrstuvwxyz";
    var expected: std.ArrayList(u8) = .empty;
    defer expected.deinit(gpa);
    var actual: std.ArrayList(u8) = .empty;
    defer actual.deinit(gpa);
    for (0..source.len) |start| for (start..source.len + 1) |end| for ([_][]const u8{ "", "x", "नम" }) |prefix| {
        expected.clearRetainingCapacity();
        try expected.appendSlice(gpa, prefix);
        try expected.appendSlice(gpa, source[start..end]);
        actual.clearAndFree(gpa);
        try actual.appendSlice(gpa, prefix);
        try appendSmall(gpa, &actual, source[start..end]);
        try testing.expectEqualSlices(u8, expected.items, actual.items);
    };
}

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
