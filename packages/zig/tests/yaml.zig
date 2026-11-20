//! A YAML reader for the test data (`test_data/**/*.yaml`), used only by the tests and the
//! benchmarks of this package (never by the library). Zig's std has no YAML parser.
//!
//! It reads the part of YAML that the test data uses, and fails (with the line) on anything else:
//!
//! - block sequences (`- item`) and block mappings (`key: value`), nested by indentation
//! - keys: plain (`from`) or double-quoted (`"all_to_normal:..."`)
//! - scalars: plain (`Devanagari`, `mI\|uze^`: no escapes), double-quoted with all the YAML
//!   escapes (`\n`, `\\`, `\"`, `\uXXXX`, `\UXXXXXXXX`, `\_`, ...), single-quoted (`''` is `'`),
//!   and literal blocks (`|`, `|-`, `|+`)
//! - comments: whole lines, and after a value (` #`)
//! - `~`, `null` and an empty value are null
//!
//! Not supported (an error): flow collections (`[...]`, `{...}`), anchors and aliases, tags,
//! folded blocks (`>`), multi-line plain or quoted scalars, several documents, tabs as indentation.
//!
//! `parse` gives the tree (`Node`); `parseAs` decodes it into a Zig type (structs, optionals,
//! slices, `[]const u8`, `bool`, integers, and `Map(V)` for maps with any keys). Everything is
//! allocated with the given allocator: use an arena and free it all at once.

const std = @import("std");
const Allocator = std.mem.Allocator;

pub const Error = Allocator.Error || error{
    /// The text is not YAML, or uses a part of YAML that is not supported (see `Diagnostics`).
    YamlSyntax,
    /// The YAML does not match the type given to `parseAs` (see `Diagnostics`).
    YamlType,
};

/// Where and why parsing failed.
pub const Diagnostics = struct {
    /// 1-based line number (0: no line)
    line: usize = 0,
    message: []const u8 = "",
};

pub const Node = struct {
    /// 1-based line number where the node starts
    line: usize,
    value: Value,

    pub const Value = union(enum) {
        null,
        scalar: Scalar,
        seq: []const Node,
        map: []const Entry,
    };
};

pub const Scalar = struct {
    text: []const u8,
    /// a plain (not quoted, not block) scalar: only these are read as `bool` / integers
    plain: bool,
};

pub const Entry = struct {
    key: []const u8,
    value: Node,
};

/// A mapping with any keys (in their order in the YAML), for `parseAs`.
pub fn Map(comptime V: type) type {
    return struct {
        keys: []const []const u8,
        values: []const V,

        pub const yaml_map_value = V;

        pub fn get(m: @This(), key: []const u8) ?V {
            for (m.keys, m.values) |k, v| {
                if (std.mem.eql(u8, k, key)) return v;
            }
            return null;
        }
    };
}

/// Parses a YAML document into its tree.
pub fn parse(gpa: Allocator, source: []const u8, diag: ?*Diagnostics) Error!Node {
    var p: Parser = .{ .gpa = gpa, .diag = diag, .lines = try splitLines(gpa, source, diag) };
    const line = p.peek() orelse return .{ .line = 0, .value = .null };
    if (line.indent != 0) return p.fail(line.number, "the document must start at column 1");
    const node = try p.parseNode(0);
    if (p.peek()) |extra| return p.fail(extra.number, "unexpected text after the document (bad indentation?)");
    return node;
}

/// Parses a YAML document and decodes it into `T`.
pub fn parseAs(comptime T: type, gpa: Allocator, source: []const u8, diag: ?*Diagnostics) Error!T {
    const node = try parse(gpa, source, diag);
    return decode(T, gpa, node, diag);
}

// ---- lines ----

const Line = struct {
    /// 1-based line number
    number: usize,
    /// the whole line (no line break)
    raw: []const u8,
    /// columns before the content (spaces)
    indent: usize,
    /// the line after the indentation; for the content of a sequence item (`- key: v`), the text
    /// after the `- `
    content: []const u8,

    fn isBlank(l: Line) bool {
        return l.content.len == 0 or l.content[0] == '#';
    }
};

fn splitLines(gpa: Allocator, source: []const u8, diag: ?*Diagnostics) Error![]Line {
    var lines: std.ArrayList(Line) = .empty;
    // a UTF-8 byte order mark is not part of the text
    const text = if (std.mem.startsWith(u8, source, "\xEF\xBB\xBF")) source[3..] else source;
    var it = std.mem.splitScalar(u8, text, '\n');
    var number: usize = 0;
    while (it.next()) |raw_line| {
        number += 1;
        const raw = std.mem.trimEnd(u8, raw_line, "\r");
        var indent: usize = 0;
        while (indent < raw.len and raw[indent] == ' ') indent += 1;
        const content = std.mem.trimEnd(u8, raw[indent..], " \t");
        if (content.len > 0 and content[0] == '\t') {
            if (diag) |d| d.* = .{ .line = number, .message = "tabs are not allowed as indentation" };
            return error.YamlSyntax;
        }
        try lines.append(gpa, .{ .number = number, .raw = raw, .indent = indent, .content = content });
    }
    return lines.items;
}

fn isSeqItem(content: []const u8) bool {
    return std.mem.eql(u8, content, "-") or std.mem.startsWith(u8, content, "- ");
}

// ---- parser ----

const Parser = struct {
    gpa: Allocator,
    diag: ?*Diagnostics,
    lines: []Line,
    pos: usize = 0,

    fn fail(p: *Parser, line: usize, message: []const u8) error{YamlSyntax} {
        if (p.diag) |d| d.* = .{ .line = line, .message = message };
        return error.YamlSyntax;
    }

    /// The next line with content (skips blank and comment lines).
    fn peek(p: *Parser) ?*Line {
        while (p.pos < p.lines.len and p.lines[p.pos].isBlank()) p.pos += 1;
        return if (p.pos < p.lines.len) &p.lines[p.pos] else null;
    }

    /// A sequence or a mapping starting at the next line, which is at column `indent`.
    fn parseNode(p: *Parser, indent: usize) Error!Node {
        const line = p.peek().?;
        std.debug.assert(line.indent == indent);
        if (isSeqItem(line.content)) return p.parseSeq(indent);
        if (try p.splitKey(line) == null) {
            // a scalar on its own line: only as a sequence item (`- text`)
            return p.fail(line.number, "expected `key: value`");
        }
        return p.parseMap(indent);
    }

    fn parseSeq(p: *Parser, indent: usize) Error!Node {
        const start = p.peek().?.number;
        var items: std.ArrayList(Node) = .empty;
        while (p.peek()) |line| {
            if (line.indent != indent or !isSeqItem(line.content)) break;
            const after_dash = line.content[1..];
            const rest = std.mem.trimStart(u8, after_dash, " ");
            if (rest.len == 0 or rest[0] == '#') {
                // the item is on the next lines (or null)
                p.pos += 1;
                try items.append(p.gpa, try p.parseBlockValue(indent, line.number));
                continue;
            }
            // `- key: value ...`: the item starts on this line, at the column after `- `
            const item_indent = indent + 1 + (after_dash.len - rest.len);
            line.indent = item_indent;
            line.content = rest;
            if (try p.splitKey(line) != null) {
                try items.append(p.gpa, try p.parseMap(item_indent));
            } else {
                p.pos += 1;
                try items.append(p.gpa, try p.parseInlineValue(rest, line.number));
            }
        }
        if (p.peek()) |next| {
            if (next.indent > indent) return p.fail(next.number, "bad indentation in a sequence");
        }
        return .{ .line = start, .value = .{ .seq = items.items } };
    }

    fn parseMap(p: *Parser, indent: usize) Error!Node {
        const start = p.peek().?.number;
        var entries: std.ArrayList(Entry) = .empty;
        while (p.peek()) |line| {
            if (line.indent != indent) break;
            if (isSeqItem(line.content)) return p.fail(line.number, "a sequence item where a `key: value` is expected");
            const kv = (try p.splitKey(line)) orelse return p.fail(line.number, "expected `key: value`");
            for (entries.items) |e| {
                if (std.mem.eql(u8, e.key, kv.key)) return p.fail(line.number, "duplicate key");
            }
            p.pos += 1;
            const value = if (kv.rest.len == 0 or kv.rest[0] == '#')
                try p.parseBlockValue(indent, line.number)
            else if (kv.rest[0] == '|')
                try p.parseLiteralBlock(kv.rest, indent, line.number)
            else
                try p.parseInlineValue(kv.rest, line.number);
            try entries.append(p.gpa, .{ .key = kv.key, .value = value });
        }
        if (p.peek()) |next| {
            if (next.indent > indent) return p.fail(next.number, "bad indentation in a mapping (or a multi-line value, which is not supported)");
        }
        return .{ .line = start, .value = .{ .map = entries.items } };
    }

    /// The value of a key (or sequence item) with nothing after it on its line: the more indented
    /// lines after it, a sequence at the same column, or null.
    fn parseBlockValue(p: *Parser, parent_indent: usize, line_number: usize) Error!Node {
        const next = p.peek() orelse return .{ .line = line_number, .value = .null };
        if (next.indent > parent_indent or (next.indent == parent_indent and isSeqItem(next.content))) {
            return p.parseNode(next.indent);
        }
        return .{ .line = line_number, .value = .null };
    }

    const KeyValue = struct { key: []const u8, rest: []const u8 };

    /// `key: rest` of a line, `null` if the line is not a key.
    fn splitKey(p: *Parser, line: *const Line) Error!?KeyValue {
        const c = line.content;
        if (c.len == 0) return null;
        if (c[0] == '"' or c[0] == '\'') {
            const q = try p.quoted(c, line.number);
            const after = c[q.end..];
            if (after.len == 0 or after[0] != ':') return null;
            if (after.len > 1 and after[1] != ' ') return null;
            return .{ .key = q.text, .rest = std.mem.trimStart(u8, after[1..], " ") };
        }
        var i: usize = 0;
        while (i < c.len) : (i += 1) {
            if (c[i] == ':' and (i + 1 == c.len or c[i + 1] == ' ')) {
                if (i == 0) return p.fail(line.number, "empty key");
                if (std.mem.indexOfAny(u8, c[0..1], "[{&*!|>%@`#")) |_| return p.fail(line.number, "unsupported key");
                return .{ .key = c[0..i], .rest = std.mem.trimStart(u8, c[i + 1 ..], " ") };
            }
            if (c[i] == '#' and i > 0 and c[i - 1] == ' ') return null; // a comment starts
        }
        return null;
    }

    /// A scalar on the line of its key / dash: quoted or plain (with an optional comment after).
    fn parseInlineValue(p: *Parser, text: []const u8, line_number: usize) Error!Node {
        switch (text[0]) {
            '"', '\'' => {
                const q = try p.quoted(text, line_number);
                const after = std.mem.trimStart(u8, text[q.end..], " ");
                if (after.len != 0 and after[0] != '#') return p.fail(line_number, "unexpected text after a quoted scalar");
                return .{ .line = line_number, .value = .{ .scalar = .{ .text = q.text, .plain = false } } };
            },
            '[', '{' => return p.fail(line_number, "flow collections (`[...]`, `{...}`) are not supported"),
            '&', '*' => return p.fail(line_number, "anchors and aliases are not supported"),
            '!' => return p.fail(line_number, "tags are not supported"),
            '>' => return p.fail(line_number, "folded blocks (`>`) are not supported"),
            '%', '@', '`' => return p.fail(line_number, "a plain scalar can not start with this character"),
            '|' => return p.fail(line_number, "a literal block (`|`) is only supported as the value of a key"),
            else => {},
        }
        // plain: up to a comment (` #`)
        var end = text.len;
        if (std.mem.indexOf(u8, text, " #")) |i| end = i;
        const plain = std.mem.trimEnd(u8, text[0..end], " \t");
        if (std.mem.eql(u8, plain, "~") or std.mem.eql(u8, plain, "null") or
            std.mem.eql(u8, plain, "Null") or std.mem.eql(u8, plain, "NULL"))
        {
            return .{ .line = line_number, .value = .null };
        }
        return .{ .line = line_number, .value = .{ .scalar = .{ .text = plain, .plain = true } } };
    }

    /// A literal block (`|`, `|-`, `|+`): the more indented lines after it, as they are.
    fn parseLiteralBlock(p: *Parser, header: []const u8, parent_indent: usize, line_number: usize) Error!Node {
        const Chomp = enum { clip, strip, keep };
        var chomp: Chomp = .clip;
        var h = header[1..];
        if (h.len > 0 and (h[0] == '-' or h[0] == '+')) {
            chomp = if (h[0] == '-') .strip else .keep;
            h = h[1..];
        }
        h = std.mem.trimStart(u8, h, " ");
        if (h.len != 0 and h[0] != '#') return p.fail(line_number, "unsupported literal block header (indentation indicators are not supported)");

        var out: std.ArrayList(u8) = .empty;
        var block_indent: ?usize = null;
        var pending_newlines: usize = 0;
        while (p.pos < p.lines.len) {
            const l = p.lines[p.pos];
            const blank = std.mem.trimEnd(u8, l.raw, " ").len == 0;
            if (!blank and l.indent <= parent_indent) break;
            if (!blank and block_indent == null) block_indent = l.indent;
            if (blank and (block_indent == null or l.raw.len <= block_indent.?)) {
                pending_newlines += 1;
                p.pos += 1;
                continue;
            }
            const bi = block_indent.?;
            if (l.indent < bi) return p.fail(l.number, "a literal block line is less indented than its first line");
            // lines of the block: the text after the block indentation, with a line break
            if (out.items.len > 0 or pending_newlines > 0) {
                try out.appendNTimes(p.gpa, '\n', pending_newlines + @intFromBool(out.items.len > 0));
            }
            pending_newlines = 0;
            try out.appendSlice(p.gpa, l.raw[bi..]);
            p.pos += 1;
        }
        if (out.items.len > 0) {
            switch (chomp) {
                .clip => try out.append(p.gpa, '\n'),
                .strip => {},
                .keep => try out.appendNTimes(p.gpa, '\n', 1 + pending_newlines),
            }
        }
        return .{ .line = line_number, .value = .{ .scalar = .{ .text = out.items, .plain = false } } };
    }

    const Quoted = struct { text: []const u8, end: usize };

    /// The quoted scalar at the start of `s` (`"..."` or `'...'`), and the index after it.
    fn quoted(p: *Parser, s: []const u8, line_number: usize) Error!Quoted {
        const q = s[0];
        var i: usize = 1;
        var has_escape = false;
        while (i < s.len) : (i += 1) {
            if (q == '"' and s[i] == '\\') {
                has_escape = true;
                i += 1;
                continue;
            }
            if (s[i] == q) {
                if (q == '\'' and i + 1 < s.len and s[i + 1] == '\'') {
                    has_escape = true;
                    i += 1;
                    continue;
                }
                break;
            }
        } else return p.fail(line_number, "unterminated quoted scalar (multi-line quoted scalars are not supported)");
        const body = s[1..i];
        if (!has_escape) return .{ .text = body, .end = i + 1 };
        if (q == '\'') {
            const out = try std.mem.replaceOwned(u8, p.gpa, body, "''", "'");
            return .{ .text = out, .end = i + 1 };
        }
        return .{ .text = try p.unescape(body, line_number), .end = i + 1 };
    }

    /// The escapes of a double-quoted scalar (YAML 1.2).
    fn unescape(p: *Parser, body: []const u8, line_number: usize) Error![]const u8 {
        var out: std.ArrayList(u8) = .empty;
        try out.ensureTotalCapacity(p.gpa, body.len);
        var i: usize = 0;
        while (i < body.len) : (i += 1) {
            if (body[i] != '\\') {
                try out.append(p.gpa, body[i]);
                continue;
            }
            i += 1;
            const e = body[i];
            const simple: ?u8 = switch (e) {
                '0' => 0,
                'a' => 7,
                'b' => 8,
                't', '\t' => '\t',
                'n' => '\n',
                'v' => 11,
                'f' => 12,
                'r' => '\r',
                'e' => 27,
                ' ' => ' ',
                '"' => '"',
                '/' => '/',
                '\\' => '\\',
                else => null,
            };
            if (simple) |c| {
                try out.append(p.gpa, c);
                continue;
            }
            const cp: u21 = switch (e) {
                'N' => 0x85,
                '_' => 0xA0,
                'L' => 0x2028,
                'P' => 0x2029,
                'x', 'u', 'U' => blk: {
                    const n: usize = switch (e) {
                        'x' => 2,
                        'u' => 4,
                        else => 8,
                    };
                    if (i + 1 + n > body.len) return p.fail(line_number, "a hex escape is too short");
                    const v = std.fmt.parseInt(u32, body[i + 1 ..][0..n], 16) catch return p.fail(line_number, "a hex escape is not hex");
                    i += n;
                    break :blk std.math.cast(u21, v) orelse return p.fail(line_number, "an escape above U+10FFFF");
                },
                else => return p.fail(line_number, "unknown escape in a double-quoted scalar"),
            };
            var buf: [4]u8 = undefined;
            const len = std.unicode.utf8Encode(cp, &buf) catch return p.fail(line_number, "an escape that is not a valid codepoint");
            try out.appendSlice(p.gpa, buf[0..len]);
        }
        return out.items;
    }
};

// ---- typed decoding ----

fn typeError(diag: ?*Diagnostics, line: usize, message: []const u8) error{YamlType} {
    if (diag) |d| d.* = .{ .line = line, .message = message };
    return error.YamlType;
}

/// Decodes `node` into `T`.
pub fn decode(comptime T: type, gpa: Allocator, node: Node, diag: ?*Diagnostics) Error!T {
    if (T == []const u8) {
        return switch (node.value) {
            .scalar => |s| s.text,
            else => typeError(diag, node.line, "expected a string"),
        };
    }
    switch (@typeInfo(T)) {
        .optional => |o| {
            if (node.value == .null) return null;
            return try decode(o.child, gpa, node, diag);
        },
        .bool => {
            const s = plainScalar(node) orelse return typeError(diag, node.line, "expected true or false");
            if (std.mem.eql(u8, s, "true") or std.mem.eql(u8, s, "True") or std.mem.eql(u8, s, "TRUE")) return true;
            if (std.mem.eql(u8, s, "false") or std.mem.eql(u8, s, "False") or std.mem.eql(u8, s, "FALSE")) return false;
            return typeError(diag, node.line, "expected true or false");
        },
        .int => {
            const s = plainScalar(node) orelse return typeError(diag, node.line, "expected an integer");
            return std.fmt.parseInt(T, s, 10) catch typeError(diag, node.line, "expected an integer");
        },
        .pointer => |ptr| {
            if (ptr.size != .slice or !ptr.attrs.@"const") @compileError("unsupported type " ++ @typeName(T));
            const items = switch (node.value) {
                .seq => |s| s,
                else => return typeError(diag, node.line, "expected a sequence"),
            };
            const out = try gpa.alloc(ptr.child, items.len);
            for (items, out) |item, *o| o.* = try decode(ptr.child, gpa, item, diag);
            return out;
        },
        .@"struct" => |info| {
            const entries = switch (node.value) {
                .map => |m| m,
                else => return typeError(diag, node.line, "expected a mapping"),
            };
            if (@hasDecl(T, "yaml_map_value")) {
                const V = T.yaml_map_value;
                const keys = try gpa.alloc([]const u8, entries.len);
                const values = try gpa.alloc(V, entries.len);
                for (entries, keys, values) |e, *k, *v| {
                    k.* = e.key;
                    v.* = try decode(V, gpa, e.value, diag);
                }
                return .{ .keys = keys, .values = values };
            }
            var result: T = undefined;
            var seen: [info.field_names.len]bool = @splat(false);
            for (entries) |e| {
                const known = inline for (info.field_names, info.field_types, 0..) |name, FieldType, i| {
                    if (std.mem.eql(u8, name, e.key)) {
                        @field(result, name) = try decode(FieldType, gpa, e.value, diag);
                        seen[i] = true;
                        break true;
                    }
                } else false;
                if (!known) return typeError(diag, e.value.line, "unknown key");
            }
            inline for (info.field_names, info.field_types, info.field_attrs, 0..) |name, FieldType, attrs, i| {
                if (!seen[i]) {
                    if (attrs.defaultValue(FieldType)) |d| {
                        @field(result, name) = d;
                    } else if (@typeInfo(FieldType) == .optional) {
                        @field(result, name) = null;
                    } else return typeError(diag, node.line, "missing key: " ++ name);
                }
            }
            return result;
        },
        else => @compileError("unsupported type " ++ @typeName(T)),
    }
}

fn plainScalar(node: Node) ?[]const u8 {
    return switch (node.value) {
        .scalar => |s| if (s.plain) s.text else null,
        else => null,
    };
}

// ---- tests ----

const testing = std.testing;

fn expectSyntaxError(source: []const u8, line: usize) !void {
    var arena: std.heap.ArenaAllocator = .init(testing.allocator);
    defer arena.deinit();
    var diag: Diagnostics = .{};
    try testing.expectError(error.YamlSyntax, parse(arena.allocator(), source, &diag));
    try testing.expectEqual(line, diag.line);
}

test "the test data shapes" {
    var arena: std.heap.ArenaAllocator = .init(testing.allocator);
    defer arena.deinit();
    const Case = struct {
        index: []const u8,
        from: []const u8,
        input: []const u8,
        output: []const u8,
        options: ?Map(bool) = null,
        reversible: ?bool = null,
        context: ?usize = null,
    };
    const source =
        \\# a comment
        \\- index: 0
        \\  from: Devanagari
        \\  input: mI\|uze^ ka\_ ka\'  # a comment after a plain scalar
        \\  output: "a\nb \\ \" \u0323 \U0001F600 \_ \x41 \/"
        \\  options:
        \\    "all_to_normal:replace_avagraha_with_a": true
        \\    # a comment in a mapping
        \\    "normal_to_all:use_typing_chars": false
        \\  reversible: false
        \\
        \\- index: 0.1
        \\  from: 'it''s'
        \\  # For this text
        \\  input: |
        \\    line one
        \\
        \\    line three
        \\  output: |-
        \\    stripped
        \\  options:
        \\    # all commented
        \\  context: 2
        \\- index: "2"
        \\  from: x
        \\  options: ~
        \\  input: x # y
        \\  output: ""
    ;
    var diag: Diagnostics = .{};
    const cases = parseAs([]const Case, arena.allocator(), source, &diag) catch |err| {
        std.debug.print("line {d}: {s}\n", .{ diag.line, diag.message });
        return err;
    };
    try testing.expectEqual(3, cases.len);
    try testing.expectEqualStrings("0", cases[0].index);
    try testing.expectEqualStrings("mI\\|uze^ ka\\_ ka\\'", cases[0].input);
    try testing.expectEqualStrings("a\nb \\ \" \u{0323} \u{1F600} \u{A0} A /", cases[0].output);
    try testing.expectEqual(2, cases[0].options.?.keys.len);
    try testing.expectEqual(true, cases[0].options.?.get("all_to_normal:replace_avagraha_with_a"));
    try testing.expectEqual(false, cases[0].options.?.get("normal_to_all:use_typing_chars"));
    try testing.expectEqual(false, cases[0].reversible);
    try testing.expectEqual(null, cases[0].context);

    try testing.expectEqualStrings("0.1", cases[1].index);
    try testing.expectEqualStrings("it's", cases[1].from);
    // a blank line inside is a line break, and `|` ends with one line break
    try testing.expectEqualStrings("line one\n\nline three\n", cases[1].input);
    try testing.expectEqualStrings("stripped", cases[1].output);
    try testing.expectEqual(null, cases[1].options);
    try testing.expectEqual(2, cases[1].context);

    try testing.expectEqualStrings("2", cases[2].index);
    try testing.expectEqual(null, cases[2].options);
    try testing.expectError(error.YamlType, decode([]const u8, arena.allocator(), .{ .line = 1, .value = .null }, null));
    try testing.expectEqualStrings("x", cases[2].input);
    try testing.expectEqualStrings("", cases[2].output);
}

test "literal blocks keep trailing spaces and blank lines" {
    var arena: std.heap.ArenaAllocator = .init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    // (a normal string: `zig fmt` removes the trailing spaces of multi-line string literals)
    const S = struct { a: []const u8, b: []const u8 = "" };
    try testing.expectEqualStrings("x \n\n  y\n", (try parseAs(S, a, "a: |\n  x \n\n    y\n\n\nb: z\n", null)).a);
    try testing.expectEqualStrings("x\n\n\n", (try parseAs(S, a, "a: |+\n  x\n\n\nb: z\n", null)).a);
    try testing.expectEqualStrings("x", (try parseAs(S, a, "a: |-\n  x\n\n", null)).a);
    try testing.expectEqualStrings("", (try parseAs(S, a, "a: |\nb: z\n", null)).a);
}

test "nested sequences and an empty document" {
    var arena: std.heap.ArenaAllocator = .init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const doc = try parseAs(struct { list: []const []const u8, nested: struct { inner: []const usize } }, a,
        \\list:
        \\- a
        \\- "b"
        \\nested:
        \\  inner:
        \\    - 1
        \\    - 2
    , null);
    try testing.expectEqual(2, doc.list.len);
    try testing.expectEqualStrings("b", doc.list[1]);
    try testing.expectEqual(2, doc.nested.inner[1]);
    try testing.expectEqual(Node.Value.null, (try parse(a, "# only a comment\n\n", null)).value);
    try testing.expectEqualStrings("x", (try parseAs(struct { a: []const u8 }, a, "\xEF\xBB\xBFa: x\n", null)).a);
}

test "unsupported and broken YAML is an error with its line" {
    try expectSyntaxError("- a: [1, 2]\n", 1);
    try expectSyntaxError("a: {b: 1}\n", 1);
    try expectSyntaxError("a: &x 1\n", 1);
    try expectSyntaxError("a: *x\n", 1);
    try expectSyntaxError("a: !!str 1\n", 1);
    try expectSyntaxError("a: >\n  folded\n", 1);
    try expectSyntaxError("a: 1\nb: \"open\n", 2);
    try expectSyntaxError("a: 1\n  b: 2\n", 2);
    try expectSyntaxError("a: 1\na: 2\n", 2);
    try expectSyntaxError("a: plain\n  continued\n", 2);
    try expectSyntaxError("a: \"\\q\"\n", 1);
    try expectSyntaxError("a: \"\\u12\"\n", 1);
    try expectSyntaxError("a: \"\\uD800\"\n", 1);
    try expectSyntaxError("\ta: 1\n", 1);
    try expectSyntaxError("a: |2\n  x\n", 1);
}

test "type errors" {
    var arena: std.heap.ArenaAllocator = .init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const S = struct { n: usize, b: bool = false };
    try testing.expectError(error.YamlType, parseAs(S, a, "n: x\n", null));
    try testing.expectError(error.YamlType, parseAs(S, a, "n: \"1\"\n", null)); // quoted: a string
    try testing.expectError(error.YamlType, parseAs(S, a, "b: true\n", null)); // `n` is missing
    try testing.expectError(error.YamlType, parseAs(S, a, "n: 1\nc: 2\n", null)); // unknown key
    try testing.expectError(error.YamlType, parseAs(S, a, "n: 1\nb: yes\n", null));
    try testing.expectEqual(S{ .n = 1, .b = true }, try parseAs(S, a, "n: 1\nb: true\n", null));
}

test "nothing leaks without an arena, also on errors" {
    // with the testing allocator directly (no arena) everything must still be reachable from
    // an arena: so run the parser on an arena over the failing allocator
    try testing.checkAllAllocationFailures(testing.allocator, struct {
        fn run(gpa: Allocator) !void {
            var arena: std.heap.ArenaAllocator = .init(gpa);
            defer arena.deinit();
            _ = try parse(arena.allocator(), "- a: \"x\\ny\"\n  b: |\n    z\n", null);
        }
    }.run, .{});
}
