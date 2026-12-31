import Base

# The transliteration engine, the same as `packages/rust/src/transliterate` (`engine.rs`, `matcher.rs`,
# `tamil_ext.rs`), without custom options and typing.
#
# Everything is in two arrays: `m` has the tables, the inputs and the expected outputs (see scripts/tables.ts),
# `o` is the output. A character is one word. An array has one owner and a read gives it back beside the
# word, and a result can only be taken apart by a function that gets it as a parameter. So a function here
# ends at each read, and the next one (`step.a`, `step.b`, ...) goes on with it.
#
# Nothing is `@unsafe`: every recursion counts down a `Nat`, so all of it is proved to end.

# Words
# -----

def none() -> U32:
  4294967295

# No krama, or no parent
def empty() -> U32:
  65535

def pick(c: Bool, x: U32, y: U32) -> U32:
  match c:
    case True{}:
      x
    case False{}:
      y

def has(x: U32, bits: U32) -> Bool:
  U32.is_ne((x .&. bits : U32), 0)

def low(x: U32) -> U32:
  (x .&. 65535 : U32)

def high(x: U32) -> U32:
  U32.shrn(x, 16n)

def is_superscript(+c: U32) -> Bool:
  U32.is_eq(c, 178) || U32.is_eq(c, 179) || U32.is_eq(c, 8308)

def is_vedic_svara(+c: U32) -> Bool:
  U32.is_eq(c, 2386) || U32.is_eq(c, 2385) || U32.is_eq(c, 7386) || U32.is_eq(c, 7387)

def is_combining_mark(+c: U32) -> Bool:
  U32.is_ge(c, 768) && U32.is_le(c, 879)

# Reads
# -----

type R3 is Type:
  R3{m: Array<U32>, a: U32, b: U32, c: U32}

def load3.c(a: U32, b: U32, r: Array<U32> & U32) -> R3:
  (m, c) = r
  R3{m, a, b, c}

def load3.b(+i: U32, a: U32, r: Array<U32> & U32) -> R3:
  (m, b) = r
  load3.c(a, b, m[(i + 2 : U32)])

def load3.a(+i: U32, r: Array<U32> & U32) -> R3:
  (m, a) = r
  load3.b(i, a, m[(i + 1 : U32)])

# The words i, i + 1, i + 2
def load3(m: Array<U32>, +i: U32) -> R3:
  load3.a(i, m[i])

# Both arrays and the length of the output
type Out is Type:
  Out{m: Array<U32>, o: Array<U32>, at: U32}

# n words of m from src to the output, r is the read of the first one
def copy(n: Nat, +src: U32, +at: U32, o: Array<U32>, r: Array<U32> & U32) -> Out:
  match n:
    case 0n:
      (m, x) = r
      Out{m, o, at}
    case 1n+p:
      (m, x) = r
      +next = (src + 1 : U32)
      copy(p, next, (at + 1 : U32), o[at] <- x, m[next])

# Tables
# ------

def items_at() -> U32:
  1024

def krama_at(+base: U32, k: U32) -> U32:
  (base + 1536 + U32.shln(k, 3n) : U32)

def entry_at(+base: U32, e: U32) -> U32:
  (base + 2560 + U32.shln(e, 3n) : U32)

# anya 1, vyanjana 2, mAtrA 3, svara 4, else 0
def kind_of.go(+k: U32, vowel: Bool, vyanjana: Bool) -> U32:
  match vowel vyanjana:
    case True{} _:
      (3 + (k .&. 1) : U32)
    case False{} True{}:
      2
    case False{} False{}:
      0

def kind_of(+k: U32) -> U32:
  kind_of.go(k, U32.is_ge(k, 1) && U32.is_le(k, 44), U32.is_ge(k, 52) && U32.is_le(k, 100))

# The index of a character: ASCII is its code, one of the block 128 + its place in it, any other is 256
def index.go(+c: U32, in_block: Bool, ascii: Bool) -> U32:
  match in_block ascii:
    case True{} _:
      (128 .|. (c .&. 127) : U32)
    case False{} True{}:
      c
    case False{} False{}:
      256

def index(+c: U32, block: U32) -> U32:
  index.go(c, U32.is_eq(U32.shrn(c, 7n), block), U32.is_lt(c, 128))

# A search in a list of words: found at i - 1 when go is False and hit is True
type Find is Type:
  Find{m: Array<U32>, i: U32, hit: Bool}

def find.step(+c: U32, +i: U32, +width: U32, r: Array<U32> & U32) -> Find:
  (m, x) = r
  Find{m, (i + width : U32), U32.is_eq(x, c)}

# Looks at each width-th word from i on for c, at most n of them
def find(n: Nat, +c: U32, +width: U32, f: Find) -> Find:
  match n f:
    case 0n Find{m, i, hit}:
      Find{m, i, hit}
    case 1n+p Find{m, i, True{}}:
      Find{m, i, True{}}
    case 1n+p Find{m, +i, False{}}:
      find(p, c, width, find.step(c, i, width, m[i]))

def found(+back: U32, other: U32, f: Find) -> Array<U32> & U32:
  match f:
    case Find{m, i, True{}}:
      m[(i - back : U32)]
    case Find{m, i, False{}}:
      (m, other)

# What a character starts (table 0: an entry, `32768 |` a krama, or 65534 and up) or which krama it is
# (table 1), 65535 if there is none
def look.others(+base: U32, +table: U32, +c: U32, r: Array<U32> & U32) -> Array<U32> & U32:
  (m, count) = r
  found((2 - table : U32), empty(), find(U32.to_nat(count), c, 3, Find{m, (base + 64 : U32), False{}}))

def look.go(direct: Bool, +base: U32, +table: U32, +c: U32, +i: U32, m: Array<U32>) -> Array<U32> & U32:
  match direct:
    case True{}:
      m[(base + 512 + U32.shln(table, 8n) + i : U32)]
    case False{}:
      look.others(base, table, c, m[(base + 7 : U32)])

def look.at(+base: U32, +table: U32, +c: U32, +i: U32, m: Array<U32>) -> Array<U32> & U32:
  look.go(U32.is_lt(i, 256), base, table, c, i, m)

def look(m: Array<U32>, +base: U32, block: U32, +table: U32, +c: U32) -> Array<U32> & U32:
  look.at(base, table, c, index(c, block), m)

# The entry that c continues the entry e to, or none
def next.list(+base: U32, +c: U32, r: Array<U32> & U32) -> Array<U32> & U32:
  (m, +list) = r
  found(1, none(), find(U32.to_nat(high(list)), c, 2, Find{m, (base + low(list) : U32), False{}}))

def next(m: Array<U32>, +base: U32, e: U32, +c: U32) -> Array<U32> & U32:
  next.list(base, c, m[(entry_at(base, e) + 6 : U32)])

def parent.of(r: Array<U32> & U32) -> Array<U32> & U32:
  (m, x) = r
  (m, high(x))

# The entry of the text without its last character, or `empty`
def parent(m: Array<U32>, +base: U32, e: U32) -> Array<U32> & U32:
  parent.of(m[(entry_at(base, e) + 5 : U32)])

# Context
# -------

# What stays the same in a text
type Cx is Data:
  Cx{
    from: U32,     # where the tables of the two scripts are
    to: U32,
    mode: U32,     # 0 no joiner, 1 from a brahmic script to another one, 2 the other way
    to_tamil: Bool,
    from_tamil: Bool,
    from_brahmic: Bool,
    om_at_start: Bool, # om is only read at the start of a word
    block: U32,    # of the source script
    usual: U32,    # the same for the usual loop, none if it has no letters there
    nuqta: U32,    # of the brahmic script of the two
    halant: U32,
    from_halant: U32,
    joiner: U32,   # what joins the letters: the halant or the inherent vowel
    dead: U32      # the entry of a sign written as a dead consonant (Tamil M)
  }

def Cx.from(cx: Cx) -> U32:
  Cx{from, _, _, _, _, _, _, _, _, _, _, _, _, _} = cx
  from

def Cx.to(cx: Cx) -> U32:
  Cx{_, to, _, _, _, _, _, _, _, _, _, _, _, _} = cx
  to

def Cx.mode(cx: Cx) -> U32:
  Cx{_, _, mode, _, _, _, _, _, _, _, _, _, _, _} = cx
  mode

def Cx.to_tamil(cx: Cx) -> Bool:
  Cx{_, _, _, x, _, _, _, _, _, _, _, _, _, _} = cx
  x

def Cx.from_tamil(cx: Cx) -> Bool:
  Cx{_, _, _, _, x, _, _, _, _, _, _, _, _, _} = cx
  x

def Cx.from_brahmic(cx: Cx) -> Bool:
  Cx{_, _, _, _, _, x, _, _, _, _, _, _, _, _} = cx
  x

def Cx.om_at_start(cx: Cx) -> Bool:
  Cx{_, _, _, _, _, _, x, _, _, _, _, _, _, _} = cx
  x

def Cx.block(cx: Cx) -> U32:
  Cx{_, _, _, _, _, _, _, x, _, _, _, _, _, _} = cx
  x

def Cx.usual(cx: Cx) -> U32:
  Cx{_, _, _, _, _, _, _, _, x, _, _, _, _, _} = cx
  x

def Cx.nuqta(cx: Cx) -> U32:
  Cx{_, _, _, _, _, _, _, _, _, x, _, _, _, _} = cx
  x

def Cx.halant(cx: Cx) -> U32:
  Cx{_, _, _, _, _, _, _, _, _, _, x, _, _, _} = cx
  x

def Cx.from_halant(cx: Cx) -> U32:
  Cx{_, _, _, _, _, _, _, _, _, _, _, x, _, _} = cx
  x

def Cx.joiner(cx: Cx) -> U32:
  Cx{_, _, _, _, _, _, _, _, _, _, _, _, x, _} = cx
  x

def Cx.dead(cx: Cx) -> U32:
  Cx{_, _, _, _, _, _, _, _, _, _, _, _, _, x} = cx
  x

type Loaded is Type:
  Loaded{m: Array<U32>, cx: Cx}

def mode_of(from_brahmic: Bool, to_brahmic: Bool) -> U32:
  match from_brahmic to_brahmic:
    case True{} False{}:
      1
    case False{} True{}:
      2
    case True{} True{}:
      0
    case False{} False{}:
      0

def ready.f(+from: U32, +to: U32, +ff: U32, +block: U32, +usual: U32, +fh: U32, +fn: U32, +dead: U32, +tf: U32, +th: U32, r: R3) -> Loaded:
  R3{m, +tn, joiner, _} = r
  +fb = has(ff, 1)
  +tb = has(tf, 1)
  +out = fb && Bool.not(tb)
  Loaded{m, Cx{from, to, mode_of(fb, tb), has(tf, 2), has(ff, 2), fb,
    Bool.not(fb) && Bool.not(tb) && has((ff .|. tf : U32), 4), block, usual,
    pick(out, fn, tn), pick(out, fh, th), fh, joiner, dead}}

def ready.e(+from: U32, +to: U32, +ff: U32, +block: U32, +usual: U32, +fh: U32, +fn: U32, +dead: U32, +tf: U32, r: Array<U32> & U32) -> Loaded:
  (m, +th) = r
  ready.f(from, to, ff, block, usual, fh, fn, dead, tf, th, load3(m, (to + 4 : U32)))

def ready.d(+from: U32, +to: U32, +ff: U32, +block: U32, +usual: U32, +fh: U32, +fn: U32, +dead: U32, r: Array<U32> & U32) -> Loaded:
  (m, +tf) = r
  ready.e(from, to, ff, block, usual, fh, fn, dead, tf, m[(to + 3 : U32)])

def ready.c(+from: U32, +to: U32, +ff: U32, +block: U32, +usual: U32, +fh: U32, +fn: U32, r: Array<U32> & U32) -> Loaded:
  (m, +dead) = r
  ready.d(from, to, ff, block, usual, fh, fn, dead, m[to])

def ready.b(+from: U32, +to: U32, +ff: U32, +block: U32, +usual: U32, r: R3) -> Loaded:
  R3{m, +fh, +fn, _} = r
  ready.c(from, to, ff, block, usual, fh, fn, m[(from + 6 : U32)])

def ready.a(+from: U32, +to: U32, r: R3) -> Loaded:
  R3{m, +ff, +block, +usual} = r
  ready.b(from, to, ff, block, usual, load3(m, (from + 3 : U32)))

# from, to: where the tables of the scripts are
def ready(m: Array<U32>, +from: U32, +to: U32) -> Loaded:
  ready.a(from, to, load3(m, from))

# The usual loop
# --------------

# The characters that are written as one krama, see `read_usual` in engine.rs. The action of a character is
# one word: two characters that continue it (8 bits each), its krama, and the flags.

# pos: the character read next, idx: its index, av: 1 after a vyanjana
type Loop is Type:
  Loop{m: Array<U32>, o: Array<U32>, pos: U32, at: U32, idx: U32, av: U32, go: Bool}

def loop.rest(+pos: U32, +idx: U32, +av: U32, go: Bool, out: Out) -> Loop:
  Out{m, o, at} = out
  Loop{m, o, pos, at, idx, av, go}

# (a sign that comes after a superscript goes before it: that is left to `step`)
def loop.end(long: Bool, +pos: U32, +at: U32, +idx: U32, +av: U32, +meta: U32, +k: U32, m: Array<U32>, o: Array<U32>) -> Loop:
  match long:
    case False{}:
      Loop{m, o, pos, (at + (meta .&. 255) : U32), idx, av, U32.is_lt(meta, 65536)}
    case True{}:
      loop.rest(pos, idx, av, U32.is_lt(meta, 65536),
        copy(U32.to_nat(((meta .&. 255) - 2 : U32)), (k + 3 : U32), (at + 2 : U32), o, m[(k + 3 : U32)]))

# Two characters are always written, only the length tells how many there are: no branch
def loop.put(+pos: U32, +at: U32, +idx: U32, +av: U32, +k: U32, o: Array<U32>, r: R3) -> Loop:
  R3{m, +meta, a, b} = r
  loop.end(U32.is_gt((meta .&. 255 : U32), 2), pos, at, idx, av, meta, k, m, (o[at] <- a)[(at + 1 : U32)] <- b)

def loop.vowel(+to: U32, +pos: U32, +at: U32, +idx: U32, +av: U32, o: Array<U32>, r: Array<U32> & U32) -> Loop:
  (m, +meta) = r
  +k = krama_at(to, (U32.shrn(meta, 8n) .&. 255 : U32))
  loop.put(pos, at, idx, av, k, o, load3(m, k))

def loop.krama(vowel: Bool, +to: U32, +pos: U32, +at: U32, +idx: U32, +av: U32, +k: U32, m: Array<U32>, o: Array<U32>) -> Loop:
  match vowel:
    case False{}:
      loop.put(pos, at, idx, av, k, o, load3(m, k))
    case True{}:
      loop.vowel(to, pos, at, idx, av, o, m[k])

# now: the index of the character, idx: of the next one. joins: 1 if there is a joiner in this mode
def loop.act(stop: Bool, plain: Bool, +to: U32, +joiner: U32, +joins: U32, +pos: U32, +end: U32, +at: U32, +now: U32, +idx: U32, +av: U32, +item: U32, m: Array<U32>, o: Array<U32>) -> Loop:
  match stop plain:
    case True{} _:
      Loop{m, o, pos, at, now, av, False{}}
    case False{} True{}:
      +to_at = (at + (av .&. U32.shrn(item, 24n)) : U32)
      Loop{m, (o[at] <- joiner)[to_at] <- now, end, (to_at + 1 : U32), idx, 0, True{}}
    case False{} False{}:
      loop.krama(U32.is_ne((av .&. U32.shrn(item, 29n) : U32), 0), to, end, (at + (av .&. U32.shrn(item, 24n)) : U32), idx,
        (joins .&. U32.shrn(item, 25n) : U32), krama_at(to, (U32.shrn(item, 16n) .&. 127 : U32)), m, o[at] <- joiner)

# SLOW, and a next character without an index (256 << 18) if that can continue it
def stops(item: U32, idx: U32) -> Bool:
  has(item, (1073741824 .|. (U32.shln(idx, 18n) .&. 67108864) : U32))

def continues(+item: U32, +idx: U32) -> Bool:
  U32.is_eq(idx, (item .&. 255 : U32)) || U32.is_eq(idx, (U32.shrn(item, 8n) .&. 255 : U32))

# A text of several characters: the longest one, from entry to entry
type Follow is Type:
  Follow{m: Array<U32>, entry: U32, item: U32, end: U32, idx: U32, go: Bool}

def follow.c(+entry: U32, +item: U32, +end: U32, +block: U32, r: Array<U32> & U32) -> Follow:
  (m, +c) = r
  +idx = index(c, block)
  Follow{m, entry, item, end, idx, continues(item, idx) && U32.is_ne(idx, 0)}

def follow.b(+entry: U32, +end: U32, +block: U32, r: Array<U32> & U32) -> Follow:
  (m, +item) = r
  follow.c(entry, item, end, block, m[end])

def follow.a(+from: U32, +item: U32, +end: U32, +idx: U32, +block: U32, r: Array<U32> & U32) -> Follow:
  (m, +targets) = r
  +entry = pick(U32.is_eq(idx, (item .&. 255 : U32)), low(targets), high(targets))
  follow.b(entry, (end + 1 : U32), block, m[entry_at(from, entry)])

def follow(n: Nat, +from: U32, +block: U32, f: Follow) -> Follow:
  match n f:
    case 0n Follow{m, entry, item, end, idx, go}:
      Follow{m, entry, item, end, idx, go}
    case 1n+p Follow{m, entry, item, end, idx, False{}}:
      Follow{m, entry, item, end, idx, False{}}
    case 1n+p Follow{m, +entry, +item, +end, +idx, True{}}:
      follow(p, from, block, follow.a(from, item, end, idx, block, m[(entry_at(from, entry) + 1 : U32)]))

# What is written next: the characters up to `end`, `idx` is the index of the one there
type Take is Type:
  Take{m: Array<U32>, item: U32, end: U32, idx: U32, stop: Bool}

def take.long(+ie: U32, f: Follow) -> Take:
  Follow{m, entry, +item, +end, +idx, go} = f
  Take{m, item, end, idx, U32.is_eq(idx, 0) || U32.is_eq(idx, 256) && U32.is_ne(end, ie) || stops(item, idx)}

def take.first(+item: U32, +end: U32, +idx: U32, r: Array<U32> & U32) -> Follow:
  (m, entry) = r
  Follow{m, entry, item, end, idx, U32.is_ne(idx, 0)}

def take(longer: Bool, +from: U32, +block: U32, +ie: U32, +pos: U32, +now: U32, +item: U32, +idx: U32, m: Array<U32>) -> Take:
  match longer:
    case False{}:
      Take{m, item, (pos + 1 : U32), idx, stops(item, idx)}
    case True{}:
      take.long(ie, follow(U32.to_nat((ie - pos : U32)), from, block,
        take.first(item, (pos + 1 : U32), idx, m[(from + 512 + now : U32)])))

# (the one call of `loop.act`: with a second one clang does not inline it, and the loop takes 1.7 times as long)
def loop.c(+to: U32, +joiner: U32, +joins: U32, +pos: U32, +at: U32, +now: U32, +av: U32, o: Array<U32>, t: Take) -> Loop:
  Take{m, +item, +end, +idx, stop} = t
  loop.act(stop, has(item, 268435456), to, joiner, joins, pos, end, at, now, idx, av, item, m, o)

def loop.b(+from: U32, +to: U32, +block: U32, +joiner: U32, +joins: U32, +ie: U32, +pos: U32, +at: U32, +now: U32, +av: U32, +item: U32, o: Array<U32>, r: Array<U32> & U32) -> Loop:
  (m, +c) = r
  +idx = index(c, block)
  loop.c(to, joiner, joins, pos, at, now, av, o, take(continues(item, idx), from, block, ie, pos, now, item, idx, m))

def loop.a(+from: U32, +to: U32, +block: U32, +joiner: U32, +joins: U32, +ie: U32, +pos: U32, +at: U32, +now: U32, +av: U32, o: Array<U32>, r: Array<U32> & U32) -> Loop:
  (m, +item) = r
  loop.b(from, to, block, joiner, joins, ie, pos, at, now, av, item, o, m[(pos + 1 : U32)])

# n: at least the characters that are left
def loop(n: Nat, +from: U32, +to: U32, +block: U32, +joiner: U32, +joins: U32, +ie: U32, l: Loop) -> Loop:
  match n l:
    case 0n Loop{m, o, pos, at, idx, av, go}:
      Loop{m, o, pos, at, idx, av, go}
    case 1n+p Loop{m, o, pos, at, idx, av, False{}}:
      Loop{m, o, pos, at, idx, av, False{}}
    case 1n+p Loop{m, o, +pos, +at, +idx, +av, True{}}:
      loop(p, from, to, block, joiner, joins, ie,
        loop.a(from, to, block, joiner, joins, ie, pos, at, idx, av, o, m[(from + items_at() + idx : U32)]))

# The letters read before
# -----------------------

# The last 3 items, a byte each (the last one is the lowest): the kind, and 16 for a nuqta

def push(prev: U32, kind: U32, nuqta: Bool) -> U32:
  (U32.shln((prev .&. 65535 : U32), 8n) .|. kind .|. U32.shln(Bool.to_u32(nuqta), 4n) : U32)

def is_vyanjana(prev: U32) -> Bool:
  U32.is_eq((prev .&. 15 : U32), 2)

# A vyanjana, or a vyanjana + nuqta
def ends_with_vyanjana(+prev: U32) -> Bool:
  is_vyanjana(prev) || U32.is_eq((prev .&. 3856 : U32), 528)

# A vyanjana (+ nuqta) + mAtrA: the syllable is complete
def clear_syllable(+prev: U32) -> U32:
  pick(U32.is_eq((prev .&. 15 : U32), 3) && ends_with_vyanjana(U32.shrn(prev, 8n)), 0, prev)

def needs_joiner(+mode: U32, +prev: U32) -> Bool:
  U32.is_eq(mode, 1) && ends_with_vyanjana(prev) || U32.is_eq(mode, 2) && is_vyanjana(prev)

# Writing
# -------

def put_krama.len(+k: U32, +at: U32, o: Array<U32>, r: Array<U32> & U32) -> Out:
  (m, +meta) = r
  +src = (k + 1 : U32)
  copy(U32.to_nat((meta .&. 255 : U32)), src, at, o, m[src])

def put_krama.go(is_one: Bool, +to: U32, k: U32, out: Out) -> Out:
  match is_one out:
    case False{} Out{m, o, at}:
      Out{m, o, at}
    case True{} Out{m, o, +at}:
      +address = krama_at(to, k)
      put_krama.len(address, at, o, m[address])

# The text of a krama, nothing if there is none
def put_krama(+to: U32, +k: U32, out: Out) -> Out:
  put_krama.go(U32.is_lt(k, 117), to, k, out)

def put_word(x: U32, out: Out) -> Out:
  Out{m, o, +at} = out
  Out{m, o[at] <- x, (at + 1 : U32)}

# n words from i on go one place back
def shift(n: Nat, +i: U32, r: Array<U32> & U32) -> Array<U32>:
  match n:
    case 0n:
      (o, x) = r
      o
    case 1n+p:
      (o, x) = r
      +next = (i + 1 : U32)
      shift(p, next, (o[(i - 1 : U32)] <- x)[next])

def move.d(+start: U32, +superscript: U32, +count: U32, o: Array<U32>) -> Array<U32>:
  shift(U32.to_nat(count), start, o[start])[(start + count - 1 : U32)] <- superscript

def move.c(+start: U32, +superscript: U32, +len: U32, matra: Bool, +halant_first: Bool, r: Array<U32> & U32) -> Array<U32>:
  (o, +last) = r
  +matra = matra
  move.d(start, superscript, pick(halant_first && (matra || U32.is_eq(len, 1)), 1,
    pick(matra || U32.is_ne(len, 0) && is_vedic_svara(last), len, 0)), o)

def move.b(+start: U32, +superscript: U32, +len: U32, matra: Bool, +halant: U32, r: Array<U32> & U32) -> Array<U32>:
  (o, first) = r
  move.c(start, superscript, len, matra, U32.is_ne(len, 0) && U32.is_eq(first, halant), o[(start + len - 1 : U32)])

def move.go(is_after: Bool, +start: U32, +superscript: U32, +len: U32, matra: Bool, +halant: U32, o: Array<U32>) -> Array<U32>:
  match is_after:
    case False{}:
      o
    case True{}:
      move.b(start, superscript, len, matra, halant, o[start])

def move.a(+start: U32, +len: U32, matra: Bool, +halant: U32, r: Array<U32> & U32) -> Array<U32>:
  (o, +superscript) = r
  move.go(U32.is_ne(start, 0) && is_superscript(superscript), start, superscript, len, matra, halant, o)

# To Tamil-Extended, after an item was written from start on: if a superscript is before it, a mAtrA / halant
# or a Vedic svara goes before the superscript, and of a mAtrA which starts with the halant only that
def move(yes: Bool, +start: U32, matra: Bool, +halant: U32, out: Out) -> Out:
  match yes out:
    case False{} Out{m, o, at}:
      Out{m, o, at}
    case True{} Out{m, o, +at}:
      Out{m, move.a(start, (at - start : U32), matra, halant, o[(start - 1 : U32)]), at}

# Items
# -----

# What is read at a position
type Item is Data:
  Item{
    c: U32,       # its first character
    len: U32,     # how many characters it has
    text: U32,    # where they are in the tables, 0 if it is only c
    kind: U32,
    halant: Bool,
    count: U32,   # of its kramas, 0: it is copied
    ka: U32,      # its kramas, 16 bits each
    kb: U32,
    kc: U32
  }

type Joined is Type:
  Joined{out: Out, prev: U32, written: Bool}

def put_text.go(single: Bool, c: U32, +len: U32, +text: U32, out: Out) -> Out:
  match single out:
    case True{} Out{m, o, +at}:
      Out{m, o[at] <- c, (at + 1 : U32)}
    case False{} Out{m, o, at}:
      copy(U32.to_nat(len), text, at, o, m[text])

def put_text(item: Item, out: Out) -> Out:
  Item{c, len, +text, _, _, _, _, _, _} = item
  put_text.go(U32.is_eq(text, 0), c, len, text, out)

def join.when(yes: Bool, +joiner: U32, out: Out) -> Out:
  match yes:
    case True{}:
      put_word(joiner, out)
    case False{}:
      out

def join.svara.k(+to: U32, +at: U32, o: Array<U32>, r: Array<U32> & U32) -> Out:
  (m, meta) = r
  put_krama(to, (U32.shrn(meta, 8n) .&. 255 : U32), Out{m, o, at})

# The mAtrA of the svara k
def join.svara(+to: U32, k: U32, out: Out) -> Out:
  Out{m, o, +at} = out
  join.svara.k(to, at, o, m[krama_at(to, k)])

def join.to_brahmic(after: Bool, svara: Bool, matra: Bool, halant: Bool, +cx: Cx, +item: Item, +k: U32, out: Out) -> Out:
  match after svara matra halant:
    case False{} _ _ _:
      out
    case True{} True{} _ _:
      join.svara(Cx.to(cx), k, out)
    case True{} False{} True{} _:
      put_text(item, out)
    case True{} False{} False{} True{}:
      out
    case True{} False{} False{} False{}:
      put_word(Cx.joiner(cx), out)

def join.done(prev: U32, written: Bool, out: Out) -> Joined:
  Joined{out, prev, written}

def out.len(out: Out) -> Out & U32:
  Out{m, o, +at} = out
  (Out{m, o, at}, at)

def join.two(+cx: Cx, +item: Item, +prev: U32, +kind: U32, halant: Bool, +nuqta: Bool, k: U32, r: Out & U32) -> Joined:
  (out, +start) = r
  +after = is_vyanjana(prev)
  +svara = U32.is_eq(kind, 4)
  +matra = U32.is_eq(kind, 3)
  join.done(push(prev, kind, nuqta), after && (svara || matra),
    move(Cx.to_tamil(cx), start, True{}, Cx.joiner(cx), join.to_brahmic(after, svara, matra, halant, cx, item, k, out)))

def join.go(plain: Bool, to_other: Bool, +cx: Cx, +item: Item, +prev: U32, +kind: U32, halant: Bool, +nuqta: Bool, k: U32, out: Out) -> Joined:
  match plain to_other:
    case True{} _:
      Joined{out, prev, False{}}
    case False{} True{}:
      join.done(push(prev, kind, nuqta), False{},
        join.when(U32.is_ne(kind, 3) && Bool.not(halant) && Bool.not(nuqta) && ends_with_vyanjana(prev), Cx.joiner(cx), out))
    case False{} False{}:
      join.two(cx, item, prev, kind, halant, nuqta, k, out.len(out))

# What the vyanjana before an item still needs: the inherent vowel, the halant, or the item as its mAtrA
def join.at(item: Item, +whole: Item, +cx: Cx, +prev: U32, out: Out) -> Joined:
  Item{+c, len, _, +kind, halant, _, ka, _, _} = item
  +mode = Cx.mode(cx)
  join.go(U32.is_eq(mode, 0), U32.is_eq(mode, 1), cx, whole, pick(U32.is_eq(kind, 1), clear_syllable(prev), prev), kind, halant,
    U32.is_eq(len, 1) && U32.is_eq(c, Cx.nuqta(cx)) && U32.is_ne(c, 0), low(ka), out)

# The part of the output is read again and written after what was read before
type State is Type:
  State{m: Array<U32>, o: Array<U32>, pos: U32, at: U32, prev: U32, skip: U32, go: Bool}

def write.end(+pos: U32, prev: U32, +skip: U32, out: Out) -> State:
  Out{m, o, at} = out
  State{m, o, pos, at, prev, skip, True{}}

def write.kramas(more: Bool, +to: U32, +ka: U32, +kb: U32, +kc: U32, out: Out) -> Out:
  match more:
    case False{}:
      put_krama(to, low(ka), out)
    case True{}:
      put_krama(to, low(kc), put_krama(to, high(kb), put_krama(to, low(kb), put_krama(to, high(ka), put_krama(to, low(ka), out)))))

def last_krama(+count: U32, +ka: U32, +kb: U32, kc: U32) -> U32:
  pick(U32.is_le(count, 1), low(ka), pick(U32.is_eq(count, 2), high(ka),
    pick(U32.is_eq(count, 3), low(kb), pick(U32.is_eq(count, 4), high(kb), low(kc)))))

def kind_in(brahmic: Bool, +k: U32) -> U32:
  pick(brahmic, kind_of(k), 0)

def write.moved(item: Item, +cx: Cx, r: Out & U32) -> Out:
  Item{_, _, _, _, _, +count, +ka, +kb, +kc} = item
  (out, +start) = r
  move(Cx.to_tamil(cx), start, U32.is_eq(kind_of(last_krama(count, ka, kb, kc)), 3), Cx.joiner(cx),
    write.kramas(U32.is_gt(count, 1), Cx.to(cx), ka, kb, kc, out))

def write.go(written: Bool, copied: Bool, +cx: Cx, +item: Item, out: Out) -> Out:
  match written copied:
    case True{} _:
      out
    case False{} True{}:
      put_text(item, out)
    case False{} False{}:
      write.moved(item, cx, out.len(out))

def Item.count(item: Item) -> U32:
  Item{_, _, _, _, _, count, _, _, _} = item
  count

def write.a(+cx: Cx, +item: Item, +pos: U32, +skip: U32, j: Joined) -> State:
  Joined{out, prev, written} = j
  +copied = U32.is_eq(Item.count(item), 0)
  # (an unknown character ends the context)
  write.end(pos, pick(copied, 0, prev), skip, write.go(written, copied, cx, item, out))

# Writes an item, pos is after it
def write(+cx: Cx, +item: Item, +pos: U32, +prev: U32, +skip: U32, out: Out) -> State:
  write.a(cx, item, pos, skip, join.at(item, item, cx, prev, out))

# Step 1: the longest text of the map
# -----------------------------------

# The entry that is read (none: only the first character is, in step 2), pos is after its text
type Match is Type:
  Match{m: Array<U32>, pos: U32, skip: U32, entry: U32}

type Walk is Type:
  Walk{m: Array<U32>, pos: U32, entry: U32, go: Bool}

def walk.b(+pos: U32, +entry: U32, r: Array<U32> & U32) -> Walk:
  (m, +e) = r
  +stop = U32.is_eq(e, none())
  Walk{m, pick(stop, pos, (pos + 1 : U32)), pick(stop, entry, e), Bool.not(stop)}

def walk.a(+from: U32, +pos: U32, +entry: U32, r: Array<U32> & U32) -> Walk:
  (m, +c) = r
  walk.b(pos, entry, next(m, from, entry, c))

def walk(n: Nat, +from: U32, w: Walk) -> Walk:
  match n w:
    case 0n Walk{m, pos, entry, go}:
      Walk{m, pos, entry, go}
    case 1n+p Walk{m, pos, entry, False{}}:
      Walk{m, pos, entry, False{}}
    case 1n+p Walk{m, +pos, +entry, True{}}:
      walk(p, from, walk.a(from, pos, entry, m[pos]))

# After a vyanjana, a match that starts with a vowel and then becomes something else (kAUM: A, AU, AUM = om)
# is read only up to that vowel

type Retract is Type:
  Retract{m: Array<U32>, entry: U32, pos: U32, vowel: U32, result: U32, go: Bool}

def retract.d(+pos: U32, +vowel: U32, r: Array<U32> & U32) -> Retract:
  (m, +e) = r
  Retract{m, e, (pos + 1 : U32), vowel, none(), U32.is_ne(e, none())}

def retract.c(+from: U32, +entry: U32, +pos: U32, +vowel: U32, r: Array<U32> & U32) -> Retract:
  (m, +c) = r
  retract.d(pos, vowel, next(m, from, entry, c))

def retract.b(found: Bool, at_end: Bool, +from: U32, +entry: U32, +pos: U32, +vowel: U32, m: Array<U32>) -> Retract:
  match found at_end:
    case True{} _:
      Retract{m, entry, pos, vowel, vowel, False{}}
    case False{} True{}:
      Retract{m, entry, pos, vowel, none(), False{}}
    case False{} False{}:
      retract.c(from, entry, pos, vowel, m[pos])

def retract.a(+from: U32, +end: U32, +entry: U32, +pos: U32, +vowel: U32, r: R3) -> Retract:
  R3{m, +meta, ka, _} = r
  +has_krama = has(meta, 8)
  +is_vowel = has_krama && U32.is_eq((U32.shrn(meta, 5n) .&. 7 : U32), 1) && U32.is_ge(kind_of(low(ka)), 3)
  retract.b(has_krama && Bool.not(is_vowel) && U32.is_ne(vowel, none()), U32.is_eq(pos, end), from, entry, pos,
    pick(is_vowel, entry, vowel), m)

def retract(n: Nat, +from: U32, +end: U32, t: Retract) -> Retract:
  match n t:
    case 0n Retract{m, entry, pos, vowel, result, go}:
      Retract{m, entry, pos, vowel, result, go}
    case 1n+p Retract{m, entry, pos, vowel, result, False{}}:
      Retract{m, entry, pos, vowel, result, False{}}
    case 1n+p Retract{m, +entry, +pos, +vowel, result, True{}}:
      retract(p, from, end, retract.a(from, end, entry, pos, vowel, load3(m, (entry_at(from, entry) + 2 : U32))))

def retract.result(t: Retract) -> Array<U32> & U32:
  Retract{m, entry, pos, vowel, result, go} = t
  (m, result)

# Decomposed text: a letter is its base + combining marks, and the base can continue the letter before it.
# When the match cannot take the mark after it but its last letter can, it stops before that letter.

def mark.d(+head: U32, r: Array<U32> & U32) -> Array<U32> & U32:
  (m, e) = r
  (m, pick(U32.is_eq(e, none()), none(), head))

def mark.c.go(is_entry: Bool, +from: U32, +mark: U32, +head: U32, e: U32, m: Array<U32>) -> Array<U32> & U32:
  match is_entry:
    case False{}:
      (m, none())
    case True{}:
      mark.d(head, next(m, from, e, mark))

def mark.c(+from: U32, +mark: U32, +head: U32, r: Array<U32> & U32) -> Array<U32> & U32:
  (m, +e) = r
  mark.c.go(U32.is_lt(e, 32768), from, mark, head, e, m)

def mark.b.go(is_read: Bool, +from: U32, +block: U32, +last: U32, +mark: U32, +head: U32, m: Array<U32>) -> Array<U32> & U32:
  match is_read:
    case False{}:
      (m, none())
    case True{}:
      mark.c(from, mark, head, look(m, from, block, 0, last))

def mark.b(+from: U32, +block: U32, +last: U32, +mark: U32, +head: U32, r: Array<U32> & U32) -> Array<U32> & U32:
  (m, meta) = r
  mark.b.go(has(meta, 16), from, block, last, mark, head, m)

def mark.a.go(has_head: Bool, +from: U32, +block: U32, +last: U32, +mark: U32, +head: U32, m: Array<U32>) -> Array<U32> & U32:
  match has_head:
    case False{}:
      (m, none())
    case True{}:
      mark.b(from, block, last, mark, head, m[(entry_at(from, head) + 2 : U32)])

def mark.a(+from: U32, +block: U32, +last: U32, +mark: U32, r: Array<U32> & U32) -> Array<U32> & U32:
  (m, +head) = r
  mark.a.go(U32.is_ne(head, empty()), from, block, last, mark, head, m)

def mark.last(+from: U32, +block: U32, +entry: U32, +mark: U32, r: Array<U32> & U32) -> Array<U32> & U32:
  (m, +last) = r
  mark.a(from, block, last, mark, parent(m, from, entry))

# om inside a word is read as the letters of its text, the longest part of it which is read

type Part is Type:
  Part{m: Array<U32>, entry: U32, go: Bool}

def part.b(+entry: U32, r: Array<U32> & U32) -> Part:
  (m, meta) = r
  Part{m, entry, Bool.not(has(meta, 16))}

def part.a.go(is_entry: Bool, +from: U32, +entry: U32, m: Array<U32>) -> Part:
  match is_entry:
    case False{}:
      Part{m, none(), False{}}
    case True{}:
      part.b(entry, m[(entry_at(from, entry) + 2 : U32)])

def part.a(+from: U32, r: Array<U32> & U32) -> Part:
  (m, +e) = r
  part.a.go(U32.is_ne(e, empty()), from, e, m)

def part(n: Nat, +from: U32, t: Part) -> Array<U32> & U32:
  match n t:
    case 0n Part{m, entry, go}:
      (m, none())
    case 1n+p Part{m, entry, False{}}:
      (m, entry)
    case 1n+p Part{m, entry, True{}}:
      part(p, from, part.a(from, parent(m, from, entry)))

def is_in_word.bit(+c: U32, r: Array<U32> & U32) -> Array<U32> & U32:
  (m, bits) = r
  (m, (U32.shrn(bits, U32.to_nat((c .&. 31 : U32))) .&. 1 : U32))

# 1 for a letter (Unicode `Alphabetic`) or a Latin combining mark, `none` (no character) is none
def is_in_word.go(known: Bool, mark: Bool, +c: U32, m: Array<U32>) -> Array<U32> & U32:
  match known mark:
    case False{} _:
      (m, 0)
    case True{} True{}:
      (m, 1)
    case True{} False{}:
      is_in_word.bit(c, m[(204800 + U32.shrn(c, 5n) : U32)])

def is_in_word(+c: U32, m: Array<U32>) -> Array<U32> & U32:
  is_in_word.go(U32.is_lt(c, 262144), is_combining_mark(c), c, m)

# From an `other` script: the entry to read when the longest match, of several characters, is not the one

def shorten.om.go(in_word: Bool, +from: U32, +entry: U32, m: Array<U32>) -> Array<U32> & U32:
  match in_word:
    case False{}:
      (m, none())
    case True{}:
      part(8n, from, Part{m, entry, True{}})

def shorten.om.b(+from: U32, +entry: U32, r: Array<U32> & U32) -> Array<U32> & U32:
  (m, yes) = r
  shorten.om.go(U32.is_ne(yes, 0), from, entry, m)

def shorten.om.a(+from: U32, +entry: U32, r: Array<U32> & U32) -> Array<U32> & U32:
  (m, +before) = r
  shorten.om.b(from, entry, is_in_word(before, m))

def shorten.om.read(+from: U32, +start: U32, +entry: U32, r: Array<U32> & U32) -> Array<U32> & U32:
  (m, e) = r
  shorten.om.a(from, entry, m[(start - 1 : U32)])

def shorten.om(is_om: Bool, +from: U32, +start: U32, +entry: U32, r: Array<U32> & U32) -> Array<U32> & U32:
  match is_om:
    case False{}:
      r
    case True{}:
      shorten.om.read(from, start, entry, r)

def is_none(+e: U32) -> Bool:
  U32.is_eq(e, none())

def shorten.c(is_om: Bool, +from: U32, +start: U32, +entry: U32, r: Array<U32> & U32) -> Array<U32> & U32:
  (m, +e) = r
  shorten.om(is_om && is_none(e), from, start, entry, (m, e))

def shorten.mark(is_mark: Bool, +from: U32, +block: U32, +pos: U32, +entry: U32, +mark: U32, m: Array<U32>) -> Array<U32> & U32:
  match is_mark:
    case False{}:
      (m, none())
    case True{}:
      mark.last(from, block, entry, mark, m[(pos - 1 : U32)])

def shorten.b(is_om: Bool, +from: U32, +block: U32, +start: U32, +pos: U32, +entry: U32, r: Array<U32> & U32) -> Array<U32> & U32:
  (m, +mark) = r
  shorten.c(is_om, from, start, entry, shorten.mark(is_combining_mark(mark), from, block, pos, entry, mark, m))

def shorten.rest(found: Bool, is_om: Bool, +from: U32, +block: U32, +start: U32, +pos: U32, +entry: U32, e: U32, m: Array<U32>) -> Array<U32> & U32:
  match found:
    case True{}:
      (m, e)
    case False{}:
      shorten.b(is_om, from, block, start, pos, entry, m[pos])

def shorten.a(is_om: Bool, +from: U32, +block: U32, +start: U32, +pos: U32, +entry: U32, r: Array<U32> & U32) -> Array<U32> & U32:
  (m, +e) = r
  shorten.rest(Bool.not(is_none(e)), is_om, from, block, start, pos, entry, e, m)

def shorten.vowel(yes: Bool, +from: U32, +start: U32, +pos: U32, +first: U32, m: Array<U32>) -> Array<U32> & U32:
  match yes:
    case False{}:
      (m, none())
    case True{}:
      retract.result(retract(U32.to_nat((pos - start : U32)), from, pos, Retract{m, first, (start + 1 : U32), none(), none(), True{}}))

def shorten.go(+cx: Cx, +start: U32, +pos: U32, +prev: U32, +first: U32, +entry: U32, r: R3) -> Array<U32> & U32:
  R3{m, +meta, ka, _} = r
  +k = low(ka)
  +one = has(meta, 8) && U32.is_eq((U32.shrn(meta, 5n) .&. 7 : U32), 1)
  +from = Cx.from(cx)
  shorten.a(one && U32.is_eq(k, 0) && Cx.om_at_start(cx), from, Cx.block(cx), start, pos, entry,
    shorten.vowel(Bool.not(one && U32.is_ge(k, 1) && U32.is_lt(k, 32768)) && U32.is_eq(Cx.mode(cx), 2) && ends_with_vyanjana(prev),
      from, start, pos, first, m))

def shorten.len(+start: U32, +skip: U32, +entry: U32, r: Array<U32> & U32) -> Match:
  (m, meta) = r
  Match{m, (start + high(meta) : U32), skip, entry}

def shorten.end.go(is_same: Bool, +from: U32, +start: U32, +pos: U32, +skip: U32, +entry: U32, +shorter: U32, m: Array<U32>) -> Match:
  match is_same:
    case True{}:
      Match{m, pos, skip, entry}
    case False{}:
      shorten.len(start, skip, shorter, m[(entry_at(from, shorter) + 2 : U32)])

def shorten.end(+from: U32, +start: U32, +pos: U32, +skip: U32, +entry: U32, r: Array<U32> & U32) -> Match:
  (m, +shorter) = r
  shorten.end.go(is_none(shorter), from, start, pos, skip, entry, shorter, m)

# Whether the text before is a syllable that a sign written as a dead consonant (the Tamil anusvAra) can go
# with: a vyanjana, svara or mAtrA, looking past Vedic svaras. Else it is the consonant + halant.

type Before is Type:
  Before{m: Array<U32>, end: U32, c: U32, go: Bool}

def before.a(+end: U32, r: Array<U32> & U32) -> Before:
  (m, +c) = r
  Before{m, end, c, is_vedic_svara(c)}

# The last character before end that is no Vedic svara
def before(n: Nat, b: Before) -> Before:
  match n b:
    case 0n Before{m, end, c, go}:
      Before{m, end, c, go}
    case 1n+p Before{m, end, c, False{}}:
      Before{m, end, c, False{}}
    case 1n+p Before{m, +end, c, True{}}:
      before(p, before.a((end - 1 : U32), m[(end - 2 : U32)]))

def base.e(r: R3) -> Array<U32> & U32:
  R3{m, +ka, +kb, kc} = r
  (m, ka)

def base.kind(r: Array<U32> & U32) -> Array<U32> & U32:
  (m, +k) = r
  (m, kind_of(k))

def base.last(+count: U32, r: R3) -> Array<U32> & U32:
  R3{m, +ka, +kb, kc} = r
  (m, last_krama(count, ka, kb, kc))

def base.count(+address: U32, r: Array<U32> & U32) -> Array<U32> & U32:
  (m, meta) = r
  base.last((U32.shrn(meta, 5n) .&. 7 : U32), load3(m, (address + 3 : U32)))

def base.parts.go(is_entry: Bool, +from: U32, e: U32, m: Array<U32>) -> Array<U32> & U32:
  match is_entry:
    case False{}:
      (m, empty())
    case True{}:
      +address = entry_at(from, e)
      base.count(address, m[(address + 2 : U32)])

def base.parts(+from: U32, r: Array<U32> & U32) -> Array<U32> & U32:
  (m, +e) = r
  base.parts.go(Bool.not(is_none(e)), from, e, m)

def base.first.go(is_entry: Bool, +from: U32, +c: U32, e: U32, m: Array<U32>) -> Array<U32> & U32:
  match is_entry:
    case False{}:
      (m, empty())
    case True{}:
      base.parts(from, next(m, from, e, c))

def base.first(+from: U32, +c: U32, r: Array<U32> & U32) -> Array<U32> & U32:
  (m, +e) = r
  base.first.go(U32.is_lt(e, 32768), from, c, e, m)

# (a vowel sign written as its parts: the text of the last two)
def base.two(+from: U32, +block: U32, +c: U32, r: Array<U32> & U32) -> Array<U32> & U32:
  (m, +first) = r
  base.first(from, c, look(m, from, block, 0, first))

def base.krama.go(is_krama: Bool, +from: U32, +block: U32, +end: U32, +c: U32, k: U32, m: Array<U32>) -> Array<U32> & U32:
  match is_krama:
    case True{}:
      (m, k)
    case False{}:
      base.two(from, block, c, m[(end - 2 : U32)])

def base.krama(+from: U32, +block: U32, +end: U32, +c: U32, r: Array<U32> & U32) -> Array<U32> & U32:
  (m, +k) = r
  base.krama.go(U32.is_ne(k, empty()), from, block, end, c, k, m)

def base.go(+from: U32, +block: U32, b: Before) -> Array<U32> & U32:
  Before{m, +end, +c, go} = b
  base.kind(base.krama(from, block, end, c, look(m, from, block, 1, c)))

def dead.go(+first_end: U32, +pos: U32, +skip: U32, +entry: U32, r: Array<U32> & U32) -> Match:
  (m, kind) = r
  +alone = U32.is_eq(kind, 0)
  Match{m, pick(alone, first_end, pos), skip, pick(alone, none(), entry)}

def dead(is_sign: Bool, +cx: Cx, +start: U32, +pos: U32, +skip: U32, +entry: U32, m: Array<U32>) -> Match:
  match is_sign:
    case False{}:
      Match{m, pos, skip, entry}
    case True{}:
      dead.go((start + 1 : U32), pos, skip, entry, base.go(Cx.from(cx), Cx.block(cx),
        before(U32.to_nat(start), before.a(start, m[(start - 1 : U32)]))))

# From Tamil-Extended
# -------------------

# An aspirated / voiced consonant is the Tamil consonant + a superscript, and the halant, mAtrA and Vedic svaras
# are before the superscript. So that is read with the consonant, before these: `skip` is where it was.

type Ahead is Type:
  Ahead{m: Array<U32>, pos: U32, c: U32, go: Bool}

def svaras.a(+pos: U32, r: Array<U32> & U32) -> Ahead:
  (m, +c) = r
  Ahead{m, pos, c, is_vedic_svara(c)}

# The first character from pos on that is no Vedic svara
def svaras(n: Nat, l: Ahead) -> Ahead:
  match n l:
    case 0n Ahead{m, pos, c, go}:
      Ahead{m, pos, c, go}
    case 1n+p Ahead{m, pos, c, False{}}:
      Ahead{m, pos, c, False{}}
    case 1n+p Ahead{m, +pos, c, True{}}:
      svaras(p, svaras.a((pos + 1 : U32), m[(pos + 1 : U32)]))

def signs.c(+pos: U32, +c: U32, r: Array<U32> & U32) -> Ahead:
  (m, +k) = r
  Ahead{m, pos, c, U32.is_eq(kind_of(k), 3)}

# Ahead with go: c is a mAtrA
def signs.b(+cx: Cx, +pos: U32, r: Array<U32> & U32) -> Ahead:
  (m, +c) = r
  signs.c(pos, c, look(m, Cx.from(cx), Cx.block(cx), 1, c))

def signs.next(+cx: Cx, l: Ahead) -> Ahead:
  match l:
    case Ahead{m, pos, c, False{}}:
      Ahead{m, pos, c, False{}}
    case Ahead{m, +pos, c, True{}}:
      signs.b(cx, (pos + 1 : U32), m[(pos + 1 : U32)])

def signs.pos(l: Ahead) -> Array<U32> & U32:
  Ahead{m, pos, _, _} = l
  (m, pos)

# After the halant or at most two mAtrAs at pos
def signs(is_halant: Bool, +cx: Cx, +pos: U32, +c: U32, m: Array<U32>) -> Array<U32> & U32:
  match is_halant:
    case True{}:
      (m, (pos + 1 : U32))
    case False{}:
      signs.pos(signs.next(cx, signs.next(cx, signs.b(cx, pos, (m, c)))))

type Later is Type:
  Later{m: Array<U32>, skip: U32, entry: U32}

def later.d(+skip: U32, +at: U32, r: Array<U32> & U32) -> Later:
  (m, +e) = r
  Later{m, pick(is_none(e), skip, at), e}

def later.c(yes: Bool, +from: U32, +skip: U32, +entry: U32, +at: U32, +c: U32, m: Array<U32>) -> Later:
  match yes:
    case False{}:
      Later{m, skip, none()}
    case True{}:
      later.d(skip, at, next(m, from, entry, c))

def later.b(+from: U32, +skip: U32, +entry: U32, +pos: U32, +after: U32, l: Ahead) -> Later:
  Ahead{m, +at, +c, _} = l
  later.c(is_superscript(c) && U32.is_ne(at, pos) && (is_none(skip) || U32.is_eq(after, pos) && U32.is_lt(skip, pos)),
    from, skip, entry, at, c, m)

def later.a(+from: U32, +ie: U32, +skip: U32, +entry: U32, +pos: U32, r: Array<U32> & U32) -> Later:
  (m, +after) = r
  later.b(from, skip, entry, pos, after, svaras(U32.to_nat((ie - pos : U32)), svaras.a(after, m[after])))

# The entry with the superscript that comes after the signs behind pos, c is the character there
def later(+cx: Cx, +ie: U32, +skip: U32, +entry: U32, +pos: U32, +c: U32, m: Array<U32>) -> Later:
  later.a(Cx.from(cx), ie, skip, entry, pos, signs(U32.is_eq(c, Cx.from_halant(cx)), cx, pos, c, m))

# A match that ends with a halant (or a halant + a letter) that cannot be continued, but the halant starts a
# mAtrA ending in a superscript: it stops before the halant. `Later.skip` is the new pos here.

def split.h(+pos: U32, +tail: U32, r: Array<U32> & U32) -> Later:
  (m, +head) = r
  Later{m, (pos - tail : U32), pick(U32.is_eq(head, empty()), none(), head)}

def split.g.two(+from: U32, +pos: U32, r: Array<U32> & U32) -> Later:
  (m, head) = r
  split.h(pos, 2, parent(m, from, head))

def split.g.go(two: Bool, +from: U32, +pos: U32, r: Array<U32> & U32) -> Later:
  match two:
    case False{}:
      split.h(pos, 1, r)
    case True{}:
      split.g.two(from, pos, r)

def split.g(is_matra: Bool, two: Bool, +from: U32, +pos: U32, +entry: U32, m: Array<U32>) -> Later:
  match is_matra:
    case False{}:
      Later{m, pos, none()}
    case True{}:
      split.g.go(two, from, pos, parent(m, from, entry))

def split.f(two: Bool, +from: U32, +pos: U32, +entry: U32, r: R3) -> Later:
  R3{m, meta, ka, _} = r
  split.g(U32.is_eq((U32.shrn(meta, 5n) .&. 7 : U32), 1) && U32.is_eq(kind_of(low(ka)), 3), two, from, pos, entry, m)

def split.e.go(is_entry: Bool, two: Bool, +from: U32, +pos: U32, +entry: U32, e: U32, m: Array<U32>) -> Later:
  match is_entry:
    case False{}:
      Later{m, pos, none()}
    case True{}:
      split.f(two, from, pos, entry, load3(m, (entry_at(from, e) + 2 : U32)))

def split.e(two: Bool, +from: U32, +pos: U32, +entry: U32, r: Array<U32> & U32) -> Later:
  (m, +e) = r
  split.e.go(Bool.not(is_none(e)), two, from, pos, entry, e, m)

def split.d.go(yes: Bool, two: Bool, +from: U32, +pos: U32, +entry: U32, +tail: U32, +c: U32, m: Array<U32>) -> Later:
  match yes:
    case False{}:
      Later{m, pos, none()}
    case True{}:
      split.e(two, from, pos, entry, next(m, from, tail, c))

def split.d(two: Bool, +from: U32, +pos: U32, +entry: U32, +tail: U32, l: Ahead) -> Later:
  Ahead{m, _, +c, _} = l
  split.d.go(is_superscript(c), two, from, pos, entry, tail, c, m)

# (a superscript continues no text of the tail before the mAtrA is complete, so `walk` could take it: it stops
# one character early then)
type Tail is Type:
  Tail{m: Array<U32>, pos: U32, entry: U32, go: Bool}

def tail.b(+pos: U32, +entry: U32, r: Array<U32> & U32) -> Tail:
  (m, +e) = r
  +stop = is_none(e)
  Tail{m, pick(stop, pos, (pos + 1 : U32)), pick(stop, entry, e), Bool.not(stop)}

def tail.a.go(stop: Bool, +from: U32, +pos: U32, +entry: U32, +c: U32, m: Array<U32>) -> Tail:
  match stop:
    case True{}:
      Tail{m, pos, entry, False{}}
    case False{}:
      tail.b(pos, entry, next(m, from, entry, c))

def tail.a(+from: U32, +pos: U32, +entry: U32, r: Array<U32> & U32) -> Tail:
  (m, +c) = r
  tail.a.go(is_superscript(c), from, pos, entry, c, m)

def tail(n: Nat, +from: U32, t: Tail) -> Tail:
  match n t:
    case 0n Tail{m, pos, entry, go}:
      Tail{m, pos, entry, go}
    case 1n+p Tail{m, pos, entry, False{}}:
      Tail{m, pos, entry, False{}}
    case 1n+p Tail{m, +pos, +entry, True{}}:
      tail(p, from, tail.a(from, pos, entry, m[pos]))

def split.c.end(two: Bool, +from: U32, +ie: U32, +pos: U32, +entry: U32, t: Tail) -> Later:
  Tail{m, +at, +end, _} = t
  split.d(two, from, pos, entry, end, svaras(U32.to_nat((ie - pos : U32)), svaras.a(at, m[at])))

def split.c.go(is_entry: Bool, two: Bool, +from: U32, +ie: U32, +pos: U32, +entry: U32, +e: U32, m: Array<U32>) -> Later:
  match is_entry:
    case False{}:
      Later{m, pos, none()}
    case True{}:
      split.c.end(two, from, ie, pos, entry, tail(U32.to_nat((ie - pos : U32)), from, Tail{m, pos, e, True{}}))

def split.c(two: Bool, +from: U32, +ie: U32, +pos: U32, +entry: U32, r: Array<U32> & U32) -> Later:
  (m, +e) = r
  split.c.go(U32.is_lt(e, 32768), two, from, ie, pos, entry, e, m)

def split.b.two(+from: U32, +ie: U32, +pos: U32, +entry: U32, +last: U32, r: Array<U32> & U32) -> Later:
  (m, e) = r
  split.c(True{}, from, ie, pos, entry, next(m, from, e, last))

def split.b.go(two: Bool, +from: U32, +ie: U32, +pos: U32, +entry: U32, +last: U32, r: Array<U32> & U32) -> Later:
  match two:
    case False{}:
      split.c(False{}, from, ie, pos, entry, r)
    case True{}:
      split.b.two(from, ie, pos, entry, last, r)

def split.b(yes: Bool, two: Bool, +cx: Cx, +ie: U32, +pos: U32, +entry: U32, +last: U32, m: Array<U32>) -> Later:
  match yes:
    case False{}:
      Later{m, pos, none()}
    case True{}:
      +from = Cx.from(cx)
      split.b.go(two, from, ie, pos, entry, last, look(m, from, Cx.block(cx), 0, Cx.from_halant(cx)))

# x y: the last two characters of the entry, a b: the ones before pos in the input
def split.in(+cx: Cx, +ie: U32, +pos: U32, +entry: U32, +len: U32, +x: U32, +y: U32, +a: U32, r: Array<U32> & U32) -> Later:
  (m, +b) = r
  +halant = Cx.from_halant(cx)
  +one = U32.is_eq(y, halant)
  +two = Bool.not(one) && U32.is_ge(len, 2) && U32.is_eq(x, halant)
  split.b(one && U32.is_gt(len, 1) && U32.is_eq(b, y) || two && U32.is_gt(len, 2) && U32.is_eq(a, x) && U32.is_eq(b, y),
    two, cx, ie, pos, entry, y, m)

def split.a.b(+cx: Cx, +ie: U32, +pos: U32, +entry: U32, +len: U32, +x: U32, +y: U32, r: Array<U32> & U32) -> Later:
  (m, +a) = r
  split.in(cx, ie, pos, entry, len, x, y, a, m[(pos - 1 : U32)])

def split.a.y(+cx: Cx, +ie: U32, +pos: U32, +entry: U32, +len: U32, +x: U32, r: Array<U32> & U32) -> Later:
  (m, +y) = r
  split.a.b(cx, ie, pos, entry, len, x, y, m[(pos - 2 : U32)])

def split.a.x(+cx: Cx, +ie: U32, +pos: U32, +entry: U32, +len: U32, +end: U32, r: Array<U32> & U32) -> Later:
  (m, +x) = r
  split.a.y(cx, ie, pos, entry, len, x, m[(end - 1 : U32)])

def split.a.text(+cx: Cx, +ie: U32, +pos: U32, +entry: U32, +len: U32, r: Array<U32> & U32) -> Later:
  (m, text) = r
  +end = (Cx.from(cx) + text + len : U32)
  split.a.x(cx, ie, pos, entry, len, end, m[(end - 2 : U32)])

def split.a(+cx: Cx, +ie: U32, +pos: U32, +entry: U32, r: Array<U32> & U32) -> Later:
  (m, meta) = r
  split.a.text(cx, ie, pos, entry, high(meta), m[(entry_at(Cx.from(cx), entry) + 7 : U32)])

def split(+cx: Cx, +ie: U32, +pos: U32, +entry: U32, m: Array<U32>) -> Later:
  split.a(cx, ie, pos, entry, m[(entry_at(Cx.from(cx), entry) + 2 : U32)])

# done: 0 goes on, 1 the entry is read, 2 there is none
type Tamil is Type:
  Tamil{m: Array<U32>, pos: U32, skip: U32, entry: U32, go: Bool}

def tamil.split(+pos: U32, +skip: U32, +entry: U32, l: Later) -> Tamil:
  Later{m, at, +head} = l
  +stays = is_none(head)
  Tamil{m, pick(stays, pos, at), skip, pick(stays, entry, head), False{}}

def tamil.e.go(stop: Bool, last: Bool, +cx: Cx, +ie: U32, +pos: U32, +skip: U32, +entry: U32, e: U32, m: Array<U32>) -> Tamil:
  match stop last:
    case True{} _:
      Tamil{m, pos, skip, entry, False{}}
    case False{} True{}:
      tamil.split(pos, skip, entry, split(cx, ie, pos, entry, m))
    case False{} False{}:
      Tamil{m, (pos + 1 : U32), skip, e, True{}}

def tamil.e(+cx: Cx, +ie: U32, +pos: U32, +skip: U32, +entry: U32, c: U32, r: Array<U32> & U32) -> Tamil:
  (m, +e) = r
  tamil.e.go(is_none(c), is_none(e), cx, ie, pos, skip, entry, e, m)

def tamil.d.go(found: Bool, +cx: Cx, +ie: U32, +pos: U32, +skip: U32, +entry: U32, +with: U32, +c: U32, m: Array<U32>) -> Tamil:
  match found:
    case True{}:
      Tamil{m, pos, skip, with, False{}}
    case False{}:
      tamil.e(cx, ie, pos, skip, entry, c, next(m, Cx.from(cx), entry, c))

def tamil.d(+cx: Cx, +ie: U32, +pos: U32, +entry: U32, +c: U32, l: Later) -> Tamil:
  Later{m, +skip, +with} = l
  tamil.d.go(Bool.not(is_none(with)), cx, ie, pos, skip, entry, with, c, m)

def tamil.c.go(ends: Bool, +cx: Cx, +ie: U32, +pos: U32, +skip: U32, +entry: U32, +c: U32, m: Array<U32>) -> Tamil:
  match ends:
    case True{}:
      Tamil{m, pos, skip, entry, False{}}
    case False{}:
      tamil.d(cx, ie, pos, entry, c, later(cx, ie, skip, entry, pos, c, m))

def tamil.c(+cx: Cx, +ie: U32, +pos: U32, +skip: U32, +entry: U32, +c: U32, r: Array<U32> & U32) -> Tamil:
  (m, list) = r
  tamil.c.go(U32.is_eq(high(list), 0), cx, ie, pos, skip, entry, c, m)

def tamil.b(+cx: Cx, +ie: U32, +pos: U32, +skip: U32, +entry: U32, r: Array<U32> & U32) -> Tamil:
  (m, +c) = r
  tamil.c(cx, ie, pos, skip, entry, c, m[(entry_at(Cx.from(cx), entry) + 6 : U32)])

def tamil.over.go(is_entry: Bool, +cx: Cx, +ie: U32, +pos: U32, +skip: U32, +e: U32, m: Array<U32>) -> Tamil:
  match is_entry:
    case False{}:
      Tamil{m, pos, skip, none(), False{}}
    case True{}:
      tamil.b(cx, ie, (pos + 1 : U32), skip, e, m[(pos + 1 : U32)])

def tamil.over(+cx: Cx, +ie: U32, +pos: U32, +skip: U32, r: Array<U32> & U32) -> Tamil:
  (m, +e) = r
  tamil.over.go(Bool.not(is_none(e)), cx, ie, pos, skip, e, m)

# (a superscript that was read before is stepped over, another one is read)
def tamil.a.go(over: Bool, same: Bool, +cx: Cx, +ie: U32, +pos: U32, +skip: U32, +entry: U32, +c: U32, m: Array<U32>) -> Tamil:
  match over same:
    case False{} _:
      tamil.b(cx, ie, pos, skip, entry, (m, c))
    case True{} True{}:
      tamil.b(cx, ie, (pos + 1 : U32), skip, entry, m[(pos + 1 : U32)])
    case True{} False{}:
      tamil.over(cx, ie, pos, skip, next(m, Cx.from(cx), entry, c))

def tamil.a(+cx: Cx, +ie: U32, +pos: U32, +skip: U32, +entry: U32, r: Array<U32> & U32) -> Tamil:
  (m, +c) = r
  tamil.a.go(Bool.not(is_none(skip)) && is_superscript(c), U32.is_eq(skip, pos), cx, ie, pos, skip, entry, c, m)

def tamil(n: Nat, +cx: Cx, +ie: U32, t: Tamil) -> Tamil:
  match n t:
    case 0n Tamil{m, pos, skip, entry, go}:
      Tamil{m, pos, skip, entry, go}
    case 1n+p Tamil{m, pos, skip, entry, False{}}:
      Tamil{m, pos, skip, entry, False{}}
    case 1n+p Tamil{m, +pos, +skip, +entry, True{}}:
      tamil(p, cx, ie, tamil.a(cx, ie, pos, skip, entry, m[pos]))

# Step
# ----

def match.brahmic.go(is_entry: Bool, +cx: Cx, +start: U32, +pos: U32, +skip: U32, +entry: U32, m: Array<U32>) -> Match:
  match is_entry:
    case False{}:
      Match{m, (start + 1 : U32), skip, none()}
    case True{}:
      dead(U32.is_eq(entry, Cx.dead(cx)), cx, start, pos, skip, entry, m)

def match.tamil(+cx: Cx, +start: U32, t: Tamil) -> Match:
  Tamil{m, +pos, +skip, +entry, _} = t
  match.brahmic.go(Bool.not(is_none(entry)), cx, start, pos, skip, entry, m)

def match.walked.go(is_brahmic: Bool, is_long: Bool, +cx: Cx, +start: U32, +skip: U32, +prev: U32, +first: U32, +pos: U32, +entry: U32, m: Array<U32>) -> Match:
  match is_brahmic is_long:
    case True{} _:
      match.brahmic.go(True{}, cx, start, pos, skip, entry, m)
    case False{} False{}:
      Match{m, pos, skip, entry}
    case False{} True{}:
      shorten.end(Cx.from(cx), start, pos, skip, entry,
        shorten.go(cx, start, pos, prev, first, entry, load3(m, (entry_at(Cx.from(cx), entry) + 2 : U32))))

def match.walked(+cx: Cx, +start: U32, +skip: U32, +prev: U32, +first: U32, w: Walk) -> Match:
  Walk{m, +pos, +entry, _} = w
  match.walked.go(Cx.from_brahmic(cx), U32.is_ne(pos, (start + 1 : U32)), cx, start, skip, prev, first, pos, entry, m)

# first: the entry of the character at start
def match.go(from_tamil: Bool, +cx: Cx, +ie: U32, +start: U32, +skip: U32, +prev: U32, +first: U32, m: Array<U32>) -> Match:
  match from_tamil:
    case True{}:
      match.tamil(cx, start, tamil(U32.to_nat((ie - start : U32)), cx, ie, Tamil{m, (start + 1 : U32), skip, first, True{}}))
    case False{}:
      match.walked(cx, start, skip, prev, first,
        walk(U32.to_nat((ie - start : U32)), Cx.from(cx), Walk{m, (start + 1 : U32), first, True{}}))

def is_joiner_sign(+c: U32) -> Bool:
  U32.is_eq(c, 8205) || U32.is_eq(c, 8204)

# Not read as any krama: written as it is. A ZWJ / ZWNJ is not written in an `other` script.
def step.unread(drop: Bool, +cx: Cx, +c: U32, +len: U32, +text: U32, +pos: U32, +prev: U32, +skip: U32, out: Out) -> State:
  match drop:
    case True{}:
      write.end(pos, prev, skip, out)
    case False{}:
      write(cx, Item{c, len, text, 0, U32.is_eq(len, 1) && U32.is_eq(c, Cx.halant(cx)), 0, 0, 0, 0}, pos, prev, skip, out)

def step.item(is_read: Bool, +cx: Cx, +item: Item, +c: U32, +len: U32, +text: U32, +pos: U32, +prev: U32, +skip: U32, out: Out) -> State:
  match is_read:
    case True{}:
      write(cx, item, pos, prev, skip, out)
    case False{}:
      step.unread(U32.is_eq(Cx.mode(cx), 1) && is_joiner_sign(c), cx, c, len, text, pos, prev, skip, out)

def step.krama(+cx: Cx, +c: U32, +pos: U32, +at: U32, +prev: U32, +skip: U32, o: Array<U32>, r: Array<U32> & U32) -> State:
  (m, +k) = r
  step.item(U32.is_lt(k, 117), cx, Item{c, 1, 0, kind_of(k), U32.is_eq(k, 49), 1, k, 65535, 65535}, c, 1, 0, pos, prev, skip, Out{m, o, at})

def step.entry.d(+cx: Cx, +c: U32, +pos: U32, +at: U32, +prev: U32, +skip: U32, o: Array<U32>, +meta: U32, +ka: U32, +kb: U32, +kc: U32, r: Array<U32> & U32) -> State:
  (m, +text) = r
  +count = (U32.shrn(meta, 5n) .&. 7 : U32)
  +len = high(meta)
  +k = low(ka)
  +address = (Cx.from(cx) + text : U32)
  step.item(U32.is_gt(count, 1) || U32.is_eq(count, 1) && U32.is_ne(k, empty()), cx,
    Item{c, len, address, (meta .&. 7 : U32), U32.is_eq(count, 1) && U32.is_eq(k, 49) || Cx.from_tamil(cx) && U32.is_eq(c, Cx.from_halant(cx)),
      count, ka, kb, kc}, c, len, address, pos, prev, skip, Out{m, o, at})

def step.entry.c(+cx: Cx, +c: U32, +pos: U32, +at: U32, +prev: U32, +skip: U32, o: Array<U32>, +address: U32, +meta: U32, r: R3) -> State:
  R3{m, +ka, +kb, +kc} = r
  step.entry.d(cx, c, pos, at, prev, skip, o, meta, ka, kb, kc, m[(address + 7 : U32)])

def step.entry.b(+cx: Cx, +c: U32, +pos: U32, +at: U32, +prev: U32, +skip: U32, o: Array<U32>, +address: U32, r: Array<U32> & U32) -> State:
  (m, +meta) = r
  step.entry.c(cx, c, pos, at, prev, skip, o, address, meta, load3(m, (address + 3 : U32)))

def step.entry(is_entry: Bool, +cx: Cx, +c: U32, +pos: U32, +at: U32, +prev: U32, +skip: U32, o: Array<U32>, e: U32, m: Array<U32>) -> State:
  match is_entry:
    case False{}:
      # Step 2: the character in the krama texts
      step.krama(cx, c, pos, at, prev, skip, o, look(m, Cx.from(cx), Cx.block(cx), 1, c))
    case True{}:
      +address = entry_at(Cx.from(cx), e)
      step.entry.b(cx, c, pos, at, prev, skip, o, address, m[(address + 2 : U32)])

def step.matched(+cx: Cx, +c: U32, +at: U32, +prev: U32, o: Array<U32>, x: Match) -> State:
  Match{m, +pos, +skip, +entry} = x
  step.entry(Bool.not(is_none(entry)), cx, c, pos, at, prev, skip, o, entry, m)

def step.c.go(is_entry: Bool, +cx: Cx, +ie: U32, +c: U32, +pos: U32, +at: U32, +prev: U32, +skip: U32, o: Array<U32>, +first: U32, m: Array<U32>) -> State:
  match is_entry:
    case True{}:
      step.matched(cx, c, at, prev, o, match.go(Cx.from_tamil(cx), cx, ie, pos, skip, prev, first, m))
    case False{}:
      step.krama(cx, c, (pos + 1 : U32), at, prev, skip, o, (m, pick(U32.is_ge(first, 65534), empty(), (first .&. 32767 : U32))))

def step.c(+cx: Cx, +ie: U32, +c: U32, +pos: U32, +at: U32, +prev: U32, +skip: U32, o: Array<U32>, r: Array<U32> & U32) -> State:
  (m, +first) = r
  step.c.go(U32.is_lt(first, 32768), cx, ie, c, pos, at, prev, skip, o, first, m)

# (at the end of the text, or at a superscript that was read before)
def step.b(ended: Bool, skipped: Bool, +cx: Cx, +ie: U32, +c: U32, +pos: U32, +at: U32, +prev: U32, +skip: U32, o: Array<U32>, m: Array<U32>) -> State:
  match ended skipped:
    case True{} _:
      State{m, o, pos, at, prev, skip, False{}}
    case False{} True{}:
      State{m, o, (pos + 1 : U32), at, prev, none(), True{}}
    case False{} False{}:
      step.c(cx, ie, c, pos, at, prev, pick(U32.is_lt(skip, pos), none(), skip), o, look(m, Cx.from(cx), Cx.block(cx), 0, c))

def step.a(+cx: Cx, +ie: U32, +pos: U32, +at: U32, +prev: U32, +skip: U32, o: Array<U32>, r: Array<U32> & U32) -> State:
  (m, +c) = r
  step.b(U32.is_eq(pos, ie), U32.is_eq(pos, skip), cx, ie, c, pos, at, prev, skip, o, m)

# Reads the text at pos: one character or the longest text of the map there
def step(+cx: Cx, +ie: U32, s: State) -> State:
  State{m, o, +pos, +at, +prev, +skip, _} = s
  step.a(cx, ie, pos, at, prev, skip, o, m[pos])

# A text
# ------

def usual.end(+pos: U32, +prev: U32, +skip: U32, l: Loop) -> State:
  Loop{m, o, +now, at, _, av, _} = l
  State{m, o, now, at, pick(U32.is_eq(now, pos), prev, U32.shln(av, 1n)), skip, True{}}

def usual.b(+cx: Cx, +ie: U32, +pos: U32, +at: U32, +prev: U32, +skip: U32, o: Array<U32>, r: Array<U32> & U32) -> State:
  (m, +c) = r
  +block = Cx.usual(cx)
  +mode = Cx.mode(cx)
  usual.end(pos, prev, skip, loop(U32.to_nat((ie - pos : U32)), Cx.from(cx), Cx.to(cx), block, Cx.joiner(cx), pick(U32.is_eq(mode, 0), 0, 1), ie,
    Loop{m, o, pos, at, index(c, block), Bool.to_u32(needs_joiner(mode, prev)), True{}}))

def usual.go(yes: Bool, +cx: Cx, +ie: U32, +pos: U32, +at: U32, +prev: U32, +skip: U32, m: Array<U32>, o: Array<U32>) -> State:
  match yes:
    case False{}:
      State{m, o, pos, at, prev, skip, True{}}
    case True{}:
      usual.b(cx, ie, pos, at, prev, skip, o, m[pos])

def usual.a(+cx: Cx, +ie: U32, +pos: U32, +at: U32, +prev: U32, +skip: U32, m: Array<U32>, r: Array<U32> & U32) -> State:
  (o, +last) = r
  usual.go(Bool.not(Cx.from_tamil(cx)) && Bool.not(Cx.to_tamil(cx) && U32.is_ne(at, 0) && is_superscript(last)),
    cx, ie, pos, at, prev, skip, m, o)

# The loop of the usual characters, if it can read here
def usual(+cx: Cx, +ie: U32, s: State) -> State:
  State{m, o, +pos, +at, +prev, +skip, _} = s
  usual.a(cx, ie, pos, at, prev, skip, m, o[(at - 1 : U32)])

def run(n: Nat, +cx: Cx, +ie: U32, s: State) -> State:
  match n s:
    case 0n State{m, o, pos, at, prev, skip, go}:
      State{m, o, pos, at, prev, skip, go}
    case 1n+p State{m, o, pos, at, prev, skip, False{}}:
      State{m, o, pos, at, prev, skip, False{}}
    case 1n+p State{m, o, pos, at, prev, skip, True{}}:
      run(p, cx, ie, step(cx, ie, usual(cx, ie, State{m, o, pos, at, prev, skip, True{}})))

# The inherent vowel / halant that a last vyanjana still needs
def finish(+cx: Cx, s: State) -> Out:
  State{m, o, _, +at, prev, _, _} = s
  move(Cx.to_tamil(cx), at, True{}, Cx.joiner(cx), join.when(needs_joiner(Cx.mode(cx), prev), Cx.joiner(cx), Out{m, o, at}))

def transliterate.go(+ib: U32, +ie: U32, o: Array<U32>, r: Loaded) -> Out:
  Loaded{m, +cx} = r
  finish(cx, run(2n+U32.to_nat((ie - ib : U32)), cx, ie, State{m, o, ib, 0, 0, none(), True{}}))

# Transliterates the words ib..ie of m to the start of o
def transliterate(+from: U32, +to: U32, +ib: U32, +ie: U32, m: Array<U32>, o: Array<U32>) -> Out:
  transliterate.go(ib, ie, o, ready(m, from, to))

# Strings
# -------

# The `String` of Bend is a linked list of characters: these two copy one into an array and back

# Writes s from i on, and `none` after it. The place of that comes back as the length of an `Out`.
def of_string(s: String, +i: U32, m: Array<U32>, o: Array<U32>) -> Out:
  match s:
    case SNil{}:
      Out{m[i] <- none(), o, i}
    case SCon{Chr{c}, rest}:
      of_string(rest, (i + 1 : U32), m[i] <- c, o)

type Written is Type:
  Written{m: Array<U32>, o: Array<U32>, text: String}

# The n words before `end`, r is the read of the last one
def to_string(n: Nat, +end: U32, text: String, r: Array<U32> & U32) -> Array<U32> & String:
  match n:
    case 0n:
      (a, x) = r
      (a, text)
    case 1n+p:
      (a, x) = r
      +last = (end - 1 : U32)
      to_string(p, last, SCon{Chr{x}, text}, a[(last - 1 : U32)])

def string.d(m: Array<U32>, r: Array<U32> & String) -> Written:
  (o, text) = r
  Written{m, o, text}

def string.c(out: Out) -> Written:
  Out{m, o, +at} = out
  string.d(m, to_string(U32.to_nat(at), at, SNil{}, o[(at - 1 : U32)]))

def string.b(+from: U32, +to: U32, +ib: U32, input: Out) -> Written:
  Out{m, o, +ie} = input
  string.c(transliterate(from, to, ib, ie, m, o))

# Transliterates a string, m has free words from `free` on
def string(+from: U32, +to: U32, s: String, +free: U32, m: Array<U32>, o: Array<U32>) -> Written:
  string.b(from, to, (free + 1 : U32), of_string(s, (free + 1 : U32), m[free] <- none(), o))
