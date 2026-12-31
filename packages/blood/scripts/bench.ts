// Blood and Rust side by side. Needs `blood`, `cargo`, `wasm-pack`, `wasm-opt`, `node` and `bun`, and the test
// data (`bun run gen:test-data` in the repo root). In parts, each takes about a minute or less:
//
//   bun scripts/bench.ts build            builds everything into `out/`
//   bun scripts/bench.ts check            the outputs of all builds against each other and the test data
//   bun scripts/bench.ts native           speed of the native builds
//   bun scripts/bench.ts wasm             speed, load time and size of the WASM modules
//   bun scripts/bench.ts compile check    compile times, in a temporary copy of the sources: check, dev build
//   bun scripts/bench.ts compile release
//   bun scripts/bench.ts compile wasm
import { $ } from 'bun';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliCompressSync } from 'node:zlib';

const here = join(import.meta.dir, '..');
const packages = join(here, '..');
const out = join(here, 'out');
$.cwd(here);

// A linker for LTO and WASM: the one that comes with Rust, if there is no other
const sysroot = (await $`rustc --print sysroot`.text()).trim();
const host = (await $`rustc -vV`.text()).match(/host: (.*)/)![1];
const lld = join(sysroot, 'lib/rustlib', host, 'bin/gcc-ld');
const blood_env = {
  ...process.env,
  PATH: `${process.env.HOME}/.blood/bin:${process.env.PATH}:${lld}`,
  BLOOD_WASM_LD: process.env.BLOOD_WASM_LD ?? join(lld, 'wasm-ld')
};
/** The first core, to compare on one kind of core on a CPU with two */
const PIN = Bun.which('taskset') ? ['taskset', '-c', '0'] : [];

const BLOOD_NATIVE = ['build', 'lipi_bench.main', '--opt', '3', '--lto', 'full'];
// (`s`: 24% smaller than `2`, at most 4% slower)
const BLOOD_WASM = [
  'build',
  'lipilekhika_wasm',
  '--emit',
  'cdylib',
  '--target',
  'wasm32-unknown-unknown',
  '--opt',
  's',
  '--lto',
  'full'
];
const RUST_WASM_FLAGS = '-Cllvm-args=-inline-threshold=100';
const WASM_OPT = ['-O3', '--converge', '--strip-producers', '--strip-target-features'];

const NATIVE = {
  rust: 'out/rust',
  'rust x86-64-v3': 'out/rust-v3',
  'rust x86-64-v3, overflow checks': 'out/rust-v3-checks',
  blood: 'out/blood',
  'blood generic CPU': 'out/blood-generic'
};
const median = (list: number[]) => list.toSorted((a, b) => a - b)[list.length >> 1];

async function build() {
  mkdirSync(out, { recursive: true });
  await $`bun scripts/embed_script_data.ts`;
  await $`bun scripts/corpus.ts`;
  const rust = async (name: string, flags: string) => {
    const target = join(out, 'target', name);
    const env = { ...process.env, RUSTFLAGS: flags };
    await $`cargo build --release --target-dir ${target}`
      .cwd(join(here, 'bench/rust'))
      .env(env)
      .quiet();
    await $`cp ${target}/release/lipi-bench-rust ${out}/${name}`;
  };
  await rust('rust', '');
  await rust('rust-v3', '-Ctarget-cpu=x86-64-v3');
  await rust('rust-v3-checks', '-Ctarget-cpu=x86-64-v3 -Coverflow-checks=on');
  await $`blood ${BLOOD_NATIVE} -o out/blood`.env(blood_env);
  await $`blood ${BLOOD_NATIVE} -o out/blood-generic`.env({ ...blood_env, BLOOD_CPU: 'generic' });
  await $`blood ${BLOOD_WASM} -o out/blood.wasm`.env(blood_env);
  // like `packages/js/wasm/gen_wasm.sh`
  await $`wasm-pack build --profile wasm-release --target web --no-opt --out-dir ${out}/rust-wasm`
    .cwd(join(packages, 'js/wasm'))
    .env({ ...process.env, RUSTFLAGS: RUST_WASM_FLAGS })
    .quiet();
  await $`wasm-opt ${WASM_OPT} out/rust-wasm/lipilekhika_wasm_bg.wasm -o out/rust.wasm`;
  await $`out/rust out/random.bin random`;
}

async function check() {
  const runs = Object.values(NATIVE).flatMap((path) =>
    ['check', 'random'].map(async (file) => {
      const { stdout, exitCode } = await $`${path} out/${file}.bin check`.nothrow().quiet();
      return { file, path, line: stdout.toString().trim(), exitCode };
    })
  );
  const wasm = ['rust', 'blood'].map(async (name) => {
    const { stdout, exitCode } = await $`node bench/wasm.mjs out/${name}.wasm check`
      .nothrow()
      .quiet();
    return { file: 'both', path: `out/${name}.wasm`, line: stdout.toString().trim(), exitCode };
  });
  const results = await Promise.all([...runs, ...wasm]);
  for (const { file, path, line, exitCode } of results)
    console.log(exitCode ? 'FAILED' : 'ok    ', path.padEnd(22), file.padEnd(7), line);
  for (const file of ['check', 'random']) {
    const lines = new Set(results.filter((r) => r.file === file).map((r) => r.line));
    if (lines.size !== 1) throw new Error(`the outputs of ${file}.bin differ`);
  }
  if (results.at(-1)!.line !== results.at(-2)!.line)
    throw new Error('the outputs of the WASM modules differ');
  if (results.some((r) => r.exitCode)) process.exit(1);
}

/** Rounds of all programs in turn, so that a slow moment of the machine is not on one of them */
async function native() {
  const ROUNDS = 5;
  const modes = ['utf8', 'utf16', 'typing'];
  const times: Record<string, number[]> = {};
  for (let round = 0; round < ROUNDS; round++) {
    for (const [name, path] of Object.entries(NATIVE)) {
      for (const mode of name === 'blood' ? [...modes, 'utf8-reused'] : modes) {
        const line = await $`${PIN} ${path} out/corpus.bin ${mode} 15`.text();
        (times[`${name}|${mode}`] ??= []).push(+line.trim().split(' ').at(-2)! / 1e6);
      }
    }
  }
  console.log(`ms per pass over the corpus: the median pass, of ${ROUNDS} runs the median one\n`);
  console.log(' '.repeat(34) + [...modes, 'utf8-reused'].map((m) => m.padStart(12)).join(''));
  for (const name of Object.keys(NATIVE)) {
    const cells = [...modes, 'utf8-reused'].map((mode) => {
      const list = times[`${name}|${mode}`];
      return (list ? median(list).toFixed(2) : '').padStart(12);
    });
    console.log(name.padEnd(34) + cells.join(''));
  }
}

async function wasm() {
  const ROUNDS = 5;
  const run = async (runtime: string, name: string, mode: string) =>
    JSON.parse(await $`${PIN} ${runtime} bench/wasm.mjs out/${name}.wasm ${mode} 25`.text());
  const times: Record<string, number[]> = {};
  const add = (key: string, value: number) => (times[key] ??= []).push(value);
  for (let round = 0; round < ROUNDS; round++) {
    for (const name of ['rust', 'blood']) {
      for (const runtime of ['node', 'bun'])
        add(`${name}|${runtime}`, (await run(runtime, name, 'time')).median);
      const load = await run('node', name, 'load');
      for (const key of ['compile', 'instantiate', 'first_call', 'next_script'])
        add(`${name}|${key}`, load[key]);
    }
  }
  console.log(`ms, the median of ${ROUNDS} runs\n`);
  const keys = ['node', 'bun', 'compile', 'instantiate', 'first_call', 'next_script'];
  console.log(' '.repeat(8) + keys.map((k) => k.padStart(12)).join(''));
  for (const name of ['rust', 'blood']) {
    console.log(
      name.padEnd(8) +
        keys.map((k) => median(times[`${name}|${k}`]).toFixed(2).padStart(12)).join('')
    );
  }
  console.log('\nbytes        raw     gzip   brotli');
  for (const name of ['rust', 'blood']) {
    const bytes = readFileSync(join(out, `${name}.wasm`));
    const gzip = (await $`gzip -9 -n -c out/${name}.wasm`.arrayBuffer()).byteLength;
    const sizes = [bytes.length, gzip, brotliCompressSync(bytes).length];
    console.log(name.padEnd(8) + sizes.map((s) => String(s).padStart(8) + ' ').join(''));
  }
}

/** Times a step of each language in a copy of the sources, with empty caches or after an edit */
async function compile(what: string) {
  const copy = mkdtempSync(join(tmpdir(), 'lipi-compile-'));
  const skip = (path: string) => !/\/(target|out|node_modules|pkg|\.git)$/.test(path);
  for (const dir of ['rust', 'blood', 'js/wasm'])
    cpSync(join(packages, dir), join(copy, 'packages', dir), { recursive: true, filter: skip });
  writeFileSync(
    join(copy, 'Cargo.toml'),
    readFileSync(join(packages, '../Cargo.toml'), 'utf8')
      .replace(/members = \[[^\]]*\]/, 'members = ["packages/rust", "packages/js/wasm"]')
      .replace(/^exclude.*$/m, 'exclude = ["packages/blood"]')
  );
  cpSync(join(packages, '../Cargo.lock'), join(copy, 'Cargo.lock'));
  const blood_dir = join(copy, 'packages/blood');
  const bench_dir = join(blood_dir, 'bench/rust');
  let count = 0;
  /** Another number each time: Blood would find the result of one that it has seen */
  const edit = (file: string, before: RegExp, after: string) => {
    const path = join(copy, 'packages', file);
    const text = readFileSync(path, 'utf8');
    if (!before.test(text)) throw new Error(`nothing to edit in ${file}`);
    writeFileSync(path, text.replace(before, after + ++count));
  };
  const edit_rust = () =>
    edit(
      'rust/src/transliterate/engine.rs',
      /const ROOM: usize = \d+/,
      'const ROOM: usize = 32 + 0'
    );
  const edit_blood = () =>
    edit('blood/core/src/engine.blood', /const ROOM: u64 = \d+/, 'const ROOM: u64 = 1');
  const time = async (runs: number, before: () => unknown, step: () => Promise<unknown>) => {
    const list: number[] = [];
    for (let i = 0; i < runs; i++) {
      await before();
      const start = performance.now();
      await step();
      list.push(performance.now() - start);
    }
    return median(list);
  };
  let cache = 0;
  const env = () => ({ ...blood_env, BLOOD_CACHE_DIR: join(copy, `cache${cache}`) });
  const blood =
    (...args: string[]) =>
    () =>
      $`blood ${args}`.cwd(blood_dir).env(env()).quiet();
  const cold_blood = () => void cache++;
  let target = 0;
  const cargo =
    (dir: string, flags: string, ...args: string[]) =>
    () =>
      $`cargo ${args} --offline --target-dir ${join(copy, `target${target}`)}`
        .cwd(dir)
        .env({ ...process.env, RUSTFLAGS: flags })
        .quiet();
  const cold_rust = () => void target++;
  const row = (name: string, rust: number[], blood: number) =>
    console.log(
      name.padEnd(34) +
        rust.map((t) => (Number.isNaN(t) ? '-' : (t / 1000).toFixed(2)).padStart(10)).join('') +
        (blood / 1000).toFixed(2).padStart(10)
    );
  console.log('seconds, the median'.padEnd(34) + '  all deps  one crate     blood');

  /** Rust from nothing, Rust with its dependencies compiled, Blood from nothing. Then both after an edit. */
  const rows = async (
    name: string,
    runs: number,
    rust: () => Promise<unknown>,
    step: () => Promise<unknown>,
    clean: string[],
    dir: string
  ) => {
    const all = await time(runs, cold_rust, rust);
    const forget = () =>
      $`cargo clean --offline ${clean} -p lipilekhika --target-dir ${join(copy, `target${target}`)}`
        .cwd(dir)
        .quiet();
    const one = await time(3, forget, rust);
    row(`${name}, cold`, [all, one], await time(3, cold_blood, step));
    const edited = await time(5, edit_rust, rust);
    row(`${name}, one line changed`, [NaN, edited], await time(5, edit_blood, step));
  };
  if (what === 'check') {
    await rows('check', 1, cargo(bench_dir, '', 'check'), blood('check'), [], bench_dir);
    await rows(
      'dev build',
      1,
      cargo(bench_dir, '', 'build'),
      blood('build', 'lipi_bench.main', '--dev', '-o', 'dev'),
      [],
      bench_dir
    );
  } else if (what === 'release') {
    await rows(
      'release build (LTO)',
      1,
      cargo(bench_dir, '', 'build', '--release'),
      blood(...BLOOD_NATIVE, '-o', 'release'),
      ['--release'],
      bench_dir
    );
  } else {
    const wasm = join(copy, 'packages/js/wasm');
    const build = cargo(
      wasm,
      RUST_WASM_FLAGS,
      'build',
      '--profile',
      'wasm-release',
      '--target',
      'wasm32-unknown-unknown'
    );
    await rows(
      'wasm build',
      1,
      build,
      blood(...BLOOD_WASM, '-o', 'x.wasm'),
      ['--profile', 'wasm-release', '--target', 'wasm32-unknown-unknown'],
      wasm
    );
    const built = join(
      copy,
      `target${target}`,
      'wasm32-unknown-unknown/wasm-release/lipilekhika_wasm.wasm'
    );
    const post = await time(
      3,
      () => {},
      async () => {
        await $`wasm-bindgen --target web --out-dir ${copy}/bindgen ${built}`.quiet();
        await $`wasm-opt ${WASM_OPT} ${copy}/bindgen/lipilekhika_wasm_bg.wasm -o ${copy}/opt.wasm`.quiet();
      }
    );
    console.log(
      `+ wasm-bindgen and wasm-opt`.padEnd(34) +
        (post / 1000).toFixed(2).padStart(20) +
        '         -'
    );
  }
  console.log(`\n(the copy is ${copy}, delete it when it is not needed any more)`);
}

const [part, what] = process.argv.slice(2);
if (part === 'build') await build();
else if (part === 'check') await check();
else if (part === 'native') await native();
else if (part === 'wasm') await wasm();
else if (part === 'compile' && ['check', 'release', 'wasm'].includes(what)) await compile(what);
else
  console.log(
    'usage: bun scripts/bench.ts build|check|native|wasm|compile check|compile release|compile wasm'
  );
