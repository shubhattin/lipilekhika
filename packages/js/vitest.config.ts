import { defineConfig } from 'vitest/config';
import os from 'node:os';
import path from 'node:path';

const cpuCount = os.availableParallelism?.() ?? os.cpus().length;

const src = (file: string) => path.resolve(import.meta.dirname, 'src', file);

export default defineConfig({
  resolve: {
    // `lipilekhika/effect*` import the package by its name (`paths` of tsconfig.json)
    alias: [
      { find: /^lipilekhika$/, replacement: src('index.ts') },
      { find: /^lipilekhika\/typing$/, replacement: src('typing.ts') },
      { find: /^lipilekhika\/node$/, replacement: src('node.ts') },
      { find: /^lipilekhika\/wasm$/, replacement: src('wasm.ts') },
      { find: /^lipilekhika\/wasm\/slim$/, replacement: src('wasm_slim.ts') },
      { find: /^lipilekhika\/effect$/, replacement: src('effect/index.ts') }
    ]
  },
  test: {
    // Enable file-level parallelism
    fileParallelism: true,

    // Maximum number of concurrent tests
    maxConcurrency: cpuCount * 4,

    // Don't isolate environment per test file (faster but less isolated)
    isolate: false,

    coverage: {
      provider: 'v8'
    }
  }
});
