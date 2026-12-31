import Base
import ./engine.bend as E

# The benchmark program, for a file written by scripts/tables.ts:
#   bend FILE.words 0 0            compares every output with the expected one
#   bend FILE.words ROUNDS PASSES  the milliseconds that PASSES passes over all cases take, ROUNDS times
# (the clock of Bend counts milliseconds, so one pass is too short to time)

# The file
# --------

# Four bytes to a word
def words(bytes: List<&2, U32>, +i: U32, m: Array<U32>) -> Array<U32>:
  match bytes:
    case a <> b <> c <> d <> rest:
      words(rest, (i + 1 : U32), m[i] <- (a .|. U32.shln(b, 8n) .|. U32.shln(c, 16n) .|. U32.shln(d, 24n) : U32))
    case _:
      m

type Loading is Type:
  Loading{file: File, m: Array<U32>}

def load.chunk(+i: U32, m: Array<U32>, r: File & Result<&1, &1, U32 & String, List<&2, U32>>) -> IO(Loading):
  (file, bytes) = r
  do IO<Loading>:
    bytes : List<&2, U32> <- IO.pass(List<&2, U32>, bytes)
    return Loading{file, words(bytes, i, m)}

def load.close(l: Loading) -> IO(Array<U32>):
  Loading{file, m} = l
  do IO<Array<U32>>:
    Unit <- File.close(file)
    return m

# 2^18 words at a time
def load(n: Nat, +i: U32, l: Loading) -> IO(Array<U32>):
  match n:
    case 0n:
      load.close(l)
    case 1n+p:
      Loading{file, m} = l
      do IO<Array<U32>>:
        r : File & Result<&1, &1, U32 & String, List<&2, U32>> <- File.read_at(file, U32.shln(i, 2n), 1048576)
        next : Loading <- load.chunk(i, m, r)
        load(p, (i + 262144 : U32), next)

def load.sized(r: File & Result<&1, &1, U32 & String, U32>) -> IO(Array<U32>):
  (file, size) = r
  do IO<Array<U32>>:
    size : U32 <- IO.pass(U32, size)
    load(1n+U32.to_nat(U32.shrn(size, 20n)), 0, Loading{file, [0 : U32*4194304n]})

# Passes
# ------

# failed: how many outputs are wrong, first: the last of them
type Pass is Type:
  Pass{m: Array<U32>, o: Array<U32>, sum: U32, failed: U32, first: U32}

type Same is Type:
  Same{m: Array<U32>, o: Array<U32>, same: Bool}

def same.c(x: U32, m: Array<U32>, r: Array<U32> & U32) -> Same:
  (o, y) = r
  Same{m, o, U32.is_eq(x, y)}

def same.b(+i: U32, o: Array<U32>, r: Array<U32> & U32) -> Same:
  (m, x) = r
  same.c(x, m, o[i])

# The words 0..n of o and those of m from start on
def same(n: Nat, +i: U32, +start: U32, s: Same) -> Same:
  match n s:
    case 0n Same{m, o, yes}:
      Same{m, o, yes}
    case 1n+p Same{m, o, False{}}:
      Same{m, o, False{}}
    case 1n+p Same{m, o, True{}}:
      same(p, (i + 1 : U32), start, same.b(i, o, m[(start + i : U32)]))

def tally(+at: U32, +sum: U32, +failed: U32, +first: U32, +i: U32, right: Bool, s: Same) -> Pass:
  Same{m, o, yes} = s
  +wrong = Bool.not(right && yes)
  Pass{m, o, (sum + at : U32), (failed + Bool.to_u32(wrong) : U32), E.pick(wrong, i, first)}

def compare(+sum: U32, +failed: U32, +first: U32, +i: U32, +eb: U32, +ee: U32, out: E.Out) -> Pass:
  E.Out{m, o, +at} = out
  +right = U32.is_eq(at, (ee - eb : U32))
  tally(at, sum, failed, first, i, right, same(U32.to_nat(at), 0, eb, Same{m, o, right}))

def add_length(+sum: U32, +failed: U32, +first: U32, out: E.Out) -> Pass:
  E.Out{m, o, at} = out
  Pass{m, o, (sum + at : U32), failed, first}

def length(s: String, +n: U32) -> U32:
  match s:
    case SNil{}:
      n
    case SCon{c, rest}:
      length(rest, (n + 1 : U32))

def add_string(+sum: U32, t: E.Written) -> Pass:
  E.Written{m, o, text} = t
  Pass{m, o, (sum + length(text, 0) : U32), 0, 0}

type Mode is Data:
  Check{}
  Time{}
  Strings{} # through the `String` of Bend: the input is made one first, and the output is one
  Making{}  # only that first part, to take it off

def one.strings(+sum: U32, +from: U32, +to: U32, o: Array<U32>, r: Array<U32> & String) -> Pass:
  (m, text) = r
  add_string(sum, E.string(from, to, text, 4000000, m, o))

def one.making(+sum: U32, o: Array<U32>, r: Array<U32> & String) -> Pass:
  (m, text) = r
  add_string(sum, E.Written{m, o, text})

def one.mode(mode: Mode, +sum: U32, +failed: U32, +first: U32, +i: U32, +from: U32, +to: U32, +ib: U32, +ie: U32, +eb: U32, +ee: U32, m: Array<U32>, o: Array<U32>) -> Pass:
  match mode:
    case Check{}:
      compare(sum, failed, first, i, eb, ee, E.transliterate(from, to, ib, ie, m, o))
    case Time{}:
      add_length(sum, failed, first, E.transliterate(from, to, ib, ie, m, o))
    case Strings{}:
      one.strings(sum, from, to, o, E.to_string(U32.to_nat((ie - ib : U32)), ie, SNil{}, m[(ie - 1 : U32)]))
    case Making{}:
      one.making(sum, o, E.to_string(U32.to_nat((ie - ib : U32)), ie, SNil{}, m[(ie - 1 : U32)]))

def one.b(mode: Mode, +sum: U32, +failed: U32, +first: U32, +i: U32, o: Array<U32>, +from: U32, +to: U32, +ib: U32, r: E.R3) -> Pass:
  E.R3{m, +ie, +eb, +ee} = r
  one.mode(mode, sum, failed, first, i, from, to, ib, ie, eb, ee, m, o)

def one.a(mode: Mode, +sum: U32, +failed: U32, +first: U32, +i: U32, o: Array<U32>, r: E.R3) -> Pass:
  E.R3{m, +from, +to, +ib} = r
  one.b(mode, sum, failed, first, i, o, from, to, ib, E.load3(m, (212992 + U32.shln(i, 3n) + 3 : U32)))

# The case i (they start at 26 * 8192)
def one(mode: Mode, +i: U32, t: Pass) -> Pass:
  Pass{m, o, sum, failed, first} = t
  one.a(mode, sum, failed, first, i, o, E.load3(m, (212992 + U32.shln(i, 3n) : U32)))

def pass(n: Nat, +mode: Mode, +i: U32, t: Pass) -> Pass:
  match n:
    case 0n:
      t
    case 1n+p:
      pass(p, mode, (i + 1 : U32), one(mode, i, t))

def passes(n: Nat, +mode: Mode, +count: Nat, t: Pass) -> Pass:
  match n:
    case 0n:
      t
    case 1n+p:
      passes(p, mode, count, pass(count, mode, 0, t))

# Program
# -------

# (the pass is taken apart before the clock is read, so it is done by then)
def measure.end(start: Nat, t: Pass) -> IO(Pass):
  Pass{m, o, sum, failed, first} = t
  do IO<Pass>:
    now : Nat <- IO.now()
    Unit <- IO.write(Nat.show(Nat.sub(now, start)) ++ " ")
    return Pass{m, o, sum, failed, first}

def measure(+mode: Mode, +each: Nat, +count: Nat, t: Pass) -> IO(Pass):
  do IO<Pass>:
    start : Nat <- IO.now()
    measure.end(start, passes(each, mode, count, t))

def time(n: Nat, +mode: Mode, +each: Nat, +count: Nat, t: Pass) -> IO(Pass):
  match n:
    case 0n:
      IO.pure(Pass, t)
    case 1n+p:
      do IO<Pass>:
        next : Pass <- measure(mode, each, count, t)
        time(p, mode, each, count, next)

def report(+count: U32, t: Pass) -> IO(Unit):
  Pass{m, o, sum, failed, first} = t
  IO.print("cases " ++ U32.show(count) ++ ", failed " ++ U32.show(failed) ++ ", last failed " ++ U32.show(first)
    ++ ", output " ++ U32.show(sum))

def start.go(rounds: Nat, +mode: Mode, +each: Nat, +count: U32, t: Pass) -> IO(Unit):
  match rounds:
    case 0n:
      report(count, pass(U32.to_nat(count), Check{}, 0, t))
    case 1n+p:
      do IO<Unit>:
        done : Pass <- time(1n+p, mode, each, U32.to_nat(count), t)
        report(count, done)

def start(+mode: Mode, rounds: Nat, +each: Nat, r: Array<U32> & U32) -> IO(Unit):
  (m, count) = r
  start.go(rounds, mode, each, count, Pass{m, [0 : U32*65536n], 0, 0, 0})

def number(text: Maybe<&2, U32>) -> Nat:
  match text:
    case Some{n}:
      U32.to_nat(n)
    case None{}:
      0n

def mode_of(rest: List<String>) -> Mode:
  match rest:
    case "strings" <> _:
      Strings{}
    case "making" <> _:
      Making{}
    case _:
      Time{}

def with_args(args: List<String>) -> IO(Unit):
  match args:
    case program <> path <> rounds <> each <> rest:
      do IO<Unit>:
        file : File <- IO.try(File, File.open(path, "r"))
        sized : File & Result<&1, &1, U32 & String, U32> <- File.size(file)
        m : Array<U32> <- load.sized(sized)
        start(mode_of(rest), number(U32.read(rounds)), number(U32.read(each)), m[0])
    case _:
      IO.die(Unit, 1, "FILE.words ROUNDS PASSES [strings|making] (0 rounds: check)")

def main() -> IO(Unit):
  do IO<Unit>:
    args : List<String> <- IO.args()
    with_args(args)
