// Bend and Rust side by side. Uses the cases and the Rust programs of `packages/blood`: run
// `bun scripts/bench.ts build` there first. Needs `bend`, `clang`, `node` and `bun`. Each part takes less than
// a minute:
//
//   bun scripts/bench.ts build      the case files and the Bend programs, into `out/`
//   bun scripts/bench.ts check      every output of Bend against the one of Rust
//   bun scripts/bench.ts native     speed of the native builds
//   bun scripts/bench.ts js         speed of Bend's JavaScript against Rust's WASM
//   bun scripts/bench.ts compile    check and build times of Bend
import { $ } from 'bun';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const here = join(import.meta.dir, '..');
const blood = join(here, '../blood');
const rust = join(blood, 'out/rust');
process.env.PATH = `${process.env.HOME}/.bend/bin:${process.env.PATH}`;
process.env.BEND_NO_TELEMETRY = '1';
$.cwd(here);

/** The first core, to compare on one kind of core on a CPU with two */
const PINNED = Bun.which('taskset') ? ['taskset', '-c', '0'] : [];
const ONE_THREAD = ['+RTS', '--threads', '1'];
const SEEDS = Array.from({ length: 12 }, (_, i) => `${101 + i}`);
const FILES = ['corpus', 'random', ...SEEDS];
const median = (list: number[]) => list.toSorted((a, b) => a - b)[list.length >> 1];

async function build() {
  mkdirSync(join(here, 'out'), { recursive: true });
  const cases = async (name: string) => {
    let path = join(blood, `out/${name}.bin`);
    if (SEEDS.includes(name))
      await $`${rust} ${(path = `out/${name}.all.bin`)} random ${name}`.quiet();
    await $`${rust} ${path} plain out/${name}.bin`;
    await $`bun scripts/tables.ts out/${name}.bin out/${name}.words`.quiet();
  };
  // (4 at a time)
  const names = [...FILES];
  const worker = async () => {
    for (let name = names.pop(); name; name = names.pop()) await cases(name);
  };
  await Promise.all([1, 2, 3, 4].map(worker));
  await $`bend main.bend -o out/bend`;
  await $`bend main.bend -o out/bend.js`;
}

async function check() {
  const programs: [string, string[]][] = [
    ...FILES.map((name): [string, string[]] => [name, ['out/bend']]),
    ['corpus', ['node', 'out/bend.js']],
    ['random', ['bun', 'out/bend.js']]
  ];
  let [total, failed] = [0, 0];
  for (const [name, program] of programs) {
    const threads = program.length === 1 ? ONE_THREAD : [];
    const line = await $`${program} out/${name}.words 0 0 ${threads}`.text();
    const counts = line.match(/cases (\d+), failed (\d+)/)!;
    total += +counts[1];
    failed += +counts[2];
    console.log(program.join(' ').padEnd(18), name.padEnd(7), line.trim());
  }
  console.log(`${total} cases, ${failed} failed`);
  if (failed || !total) process.exit(1);
}

/** ms per pass */
async function bend(program: string[], passes: number, rounds: number, mode: string) {
  // (Node.js and Bun are not pinned: they compile and collect garbage on other threads)
  const is_native = program.length === 1;
  const [pin, threads] = is_native ? [PINNED, ONE_THREAD] : [[], []];
  const line =
    await $`${pin} ${program} out/corpus.words ${rounds} ${passes} ${mode} ${threads}`.text();
  // (the first half is for the JIT and the caches)
  const times = line
    .split(' cases')[0]
    .split(' ')
    .map((ms) => +ms / passes);
  return median(times.slice(times.length >> 1));
}

/** Rounds of all programs in turn, so that a slow moment of the machine is not on one of them */
async function rounds(count: number, rows: Record<string, () => Promise<number>>) {
  const times: Record<string, number[]> = {};
  for (let round = 0; round < count; round++)
    for (const [name, run] of Object.entries(rows)) (times[name] ??= []).push(await run());
  console.log(
    `ms per pass over the corpus, the median of ${count} runs (and the fastest and slowest one)\n`
  );
  for (const [name, list] of Object.entries(times)) {
    const [low, high] = [Math.min(...list), Math.max(...list)];
    console.log(
      name.padEnd(34),
      median(list).toFixed(2).padStart(7),
      ` ${low.toFixed(2)}-${high.toFixed(2)}`
    );
  }
}

const rust_run = (mode: string) => async () =>
  +(await $`${PINNED} ${rust} out/corpus.bin ${mode} 40`.text()).split(' ').at(-2)! / 1e6;
const wasm_run = (runtime: string) => async () => {
  const line =
    await $`${runtime} ${blood}/bench/wasm.mjs ${blood}/out/rust.wasm time 25 ../../bend/out/corpus.bin`.text();
  return JSON.parse(line).median;
};

const native = () =>
  rounds(7, {
    'rust, UTF-8': rust_run('utf8'),
    'rust, UTF-16': rust_run('utf16'),
    'bend, arrays': () => bend(['out/bend'], 20, 8, 'time'),
    'bend, strings (+ making the input)': () => bend(['out/bend'], 10, 8, 'strings'),
    'bend, making the input': () => bend(['out/bend'], 20, 8, 'making')
  });

const js = () =>
  rounds(3, {
    'rust WASM, node': wasm_run('node'),
    'rust WASM, bun': wasm_run('bun'),
    'bend JavaScript, node': () => bend(['node', 'out/bend.js'], 8, 10, 'time'),
    'bend JavaScript, bun': () => bend(['bun', 'out/bend.js'], 8, 10, 'time')
  });

async function compile() {
  const steps: Record<string, () => Promise<unknown>> = {
    'check the engine': () => $`bend engine.bend --check-only`.quiet(),
    'native build': () => $`bend main.bend -o out/timed`.quiet(),
    '  only to C': () => $`bend main.bend -o out/timed.c`.quiet(),
    'JavaScript build': () => $`bend main.bend -o out/timed.js`.quiet()
  };
  for (const [name, run] of Object.entries(steps)) {
    const times: number[] = [];
    for (let i = 0; i < 7; i++) {
      const start = performance.now();
      await run();
      times.push(performance.now() - start);
    }
    console.log(name.padEnd(20), (median(times) / 1000).toFixed(2), 's');
  }
  for (const file of ['out/bend', 'out/bend.js'])
    console.log(file.padEnd(20), readFileSync(join(here, file)).length, 'bytes');
}

const commands: Record<string, () => Promise<void>> = { build, check, native, js, compile };
const command = commands[process.argv[2]];
if (!command) throw new Error(`usage: ${Object.keys(commands).join('|')}`);
await command();
