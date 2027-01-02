import { describe, expect, test } from 'bun:test';
import { SCRIPT_LIST, type ScriptListType } from 'lipilekhika';
import { buildLayout, otherForms, otherFormsText, type Cell, type Layout } from './layout';

const SCRIPTS = (SCRIPT_LIST as readonly ScriptListType[]).filter((s) => s !== 'Normal');

const groupOf = (layout: Layout, id: string) =>
  layout.sections.flatMap((s) => s.groups).find((g) => g.id === id);
const cellsOf = (layout: Layout, id: string) =>
  (groupOf(layout, id)?.cells ?? []).filter((c): c is Cell => c !== null);
const cellWith = (layout: Layout, group: string, main: string) =>
  cellsOf(layout, group).filter((c) => c.main.text === main);

describe('compare: a letter is shown once with all the letters it stands for', () => {
  test.each([
    ['Telugu', 'ఎ ◌ె, ఏ ◌ే', 'ఒ ◌ొ, ఓ ◌ో'],
    ['Purna-Devanagari', 'ऎ ◌ॆ, ए ◌े', 'ऒ ◌ॊ, ओ ◌ो'],
    ['Romanized', 'e, ē', 'o, ō']
  ] as const)('Devanagari vs %s', async (compare, e, o) => {
    const layout = await buildLayout('Devanagari', compare);
    const [e_cell, ...e_rest] = cellWith(layout, 'svara', 'ए');
    const [o_cell, ...o_rest] = cellWith(layout, 'svara', 'ओ');
    expect(e_rest).toHaveLength(0);
    expect(o_rest).toHaveLength(0);
    expect(otherFormsText(e_cell.other)).toBe(e);
    expect(otherFormsText(o_cell.other)).toBe(o);
  });

  test('a script with both short and long e keeps them apart', async () => {
    for (const script of ['Purna-Devanagari', 'Telugu'] as const) {
      const layout = await buildLayout(script, 'Devanagari');
      const svara = cellsOf(layout, 'svara');
      // ऎ and ए are two letters here, each with the one Devanagari ए
      const e_cells = svara.filter((c) => c.other?.text === 'ए');
      expect(e_cells.length, script).toBe(2);
      for (const c of e_cells) expect(c.other?.more, script).toBeUndefined();
    }
  });

  test('a script with one e has nothing to join', async () => {
    const layout = await buildLayout('Devanagari', 'Bengali');
    for (const cell of cellsOf(layout, 'svara')) expect(cell.other?.more).toBeUndefined();
  });

  test('the varga columns stay apart, each is a letter of the compared script', async () => {
    const layout = await buildLayout('Tamil', 'Devanagari');
    const ka = groupOf(layout, 'ka')?.cells ?? [];
    expect(ka.map((c) => c?.other?.text)).toEqual(['क', 'ख', 'ग', 'घ', 'ङ']);
    expect(ka.every((c) => !c?.other?.more)).toBe(true);
  });

  test('the spellings of all the joined letters are kept', async () => {
    const layout = await buildLayout('Devanagari', 'ITRANS');
    for (const cell of cellsOf(layout, 'svara')) {
      const forms = otherForms(cell.other).map((f) => f.text);
      for (const alt of cell.other?.alternates ?? []) expect(forms).not.toContain(alt);
    }
  });

  test.each(SCRIPTS)('%s: no letter repeats outside the varga grid', async (script) => {
    for (const compare of SCRIPTS) {
      if (compare === script) continue;
      const layout = await buildLayout(script, compare);
      for (const group of layout.sections.flatMap((s) => s.groups)) {
        if (group.columns) continue;
        const letters = group.cells.flatMap((c) => (c ? [c.main.text + (c.sign?.text ?? '')] : []));
        expect(new Set(letters).size, `${script} vs ${compare}: ${group.id}`).toBe(letters.length);
      }
    }
  });
});
