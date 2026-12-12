/**
 * Representative transliteration + typing workload used to train LLVM PGO profiles
 * for the native N-API binding (used by `release_js.yml` and `scripts/bench-pgo.sh`).
 */
import {
  emulate_typing,
  load_lib,
  load_transliteration_cases,
  load_typing_cases
} from './bench_common.mjs';

const { node } = await load_lib();
await node.preloadNode();

const tr = load_transliteration_cases().filter((c) => !c.todo);
const ty = load_typing_cases().filter((c) => !c.todo);
const norm = tr.filter((c) => c.from === 'Normal');

for (let i = 0; i < 3; i++) {
  for (const c of tr) {
    await node.transliterate_node(c.input, c.from, c.to, c.options ?? undefined);
  }
}
for (const c of norm) {
  await emulate_typing(node.createTypingContext, c.input, c.to);
}
for (const c of ty) {
  await emulate_typing(node.createTypingContext, c.text, c.script, c.options);
}
