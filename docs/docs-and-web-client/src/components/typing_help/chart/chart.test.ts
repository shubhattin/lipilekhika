import { describe, expect, test } from 'bun:test';
import { SCRIPT_LIST, type ScriptListType } from 'lipilekhika';
import { buildLayout } from '../layout';
import {
  CHART_PARTS,
  DEFAULT_PARTS,
  CONTENT_TOP,
  FOOTER_HEIGHT,
  MARGIN,
  MIN_FIT_SCALE,
  PAPER,
  availableParts,
  chartBlocks,
  chartFileName,
  paginate,
  pdfPageCount,
  selectGroups,
  type ChartOptions
} from './chart_layout';
import { buildPdf } from './pdf';

const SCRIPTS = (SCRIPT_LIST as readonly ScriptListType[]).filter((s) => s !== 'Normal');
const ALL_PARTS = CHART_PARTS.map((p) => p.id);

const OPTIONS: ChartOptions[] = (['typing', 'compare'] as const).flatMap((mode) =>
  (['a4', 'letter'] as const).map((paper) => ({ mode, paper, alternates: true }))
);

describe('chart layout', () => {
  test.each(SCRIPTS)('%s: the default chart fits on one page', async (script) => {
    const layouts = {
      typing: await buildLayout(script),
      compare: await buildLayout(script, script === 'Romanized' ? 'Devanagari' : 'Romanized')
    };
    for (const opts of OPTIONS) {
      const pages = pdfPageCount(layouts[opts.mode], { ...opts, parts: DEFAULT_PARTS });
      expect(pages, `${opts.mode} on ${opts.paper}`).toBe(1);
    }
  });

  test.each(SCRIPTS)('%s: every card stays inside the page', async (script) => {
    const layout = await buildLayout(script);
    for (const opts of OPTIONS.filter((o) => o.mode === 'typing')) {
      const { width, height } = PAPER[opts.paper];
      const pages = paginate(chartBlocks(selectGroups(layout, ALL_PARTS), opts), height);
      for (const page of pages) {
        expect(page.scale).toBeGreaterThanOrEqual(MIN_FIT_SCALE);
        for (const { y, block } of page.blocks) {
          expect(CONTENT_TOP + (y + block.height) * page.scale).toBeLessThanOrEqual(
            height - MARGIN - FOOTER_HEIGHT + 0.01
          );
          for (const c of block.cells) {
            expect(c.x).toBeGreaterThanOrEqual(0);
            expect(MARGIN + c.x + c.w).toBeLessThanOrEqual(width - MARGIN + 0.01);
          }
        }
      }
    }
  });

  test('cards do not overlap', async () => {
    const layout = await buildLayout('Devanagari');
    const [block] = chartBlocks(selectGroups(layout, ['vargas', 'antahstha-ushma', 'nukta']), {
      mode: 'typing',
      paper: 'a4',
      alternates: true
    });
    const cells = block.cells;
    for (let i = 0; i < cells.length; i++)
      for (let j = i + 1; j < cells.length; j++) {
        const a = cells[i];
        const b = cells[j];
        const overlap = a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
        expect(overlap).toBe(false);
      }
  });

  test('the parts follow the script', async () => {
    const ids = async (script: ScriptListType, compare?: ScriptListType) =>
      availableParts(await buildLayout(script, compare)).map((p) => p.id);
    // ழ of Tamil is an additional consonant, the special sections are only in the typing map
    expect(await ids('Tamil')).toContain('additional');
    expect(await ids('Devanagari')).toContain('signs');
    expect(await ids('Devanagari', 'Romanized')).not.toContain('signs');
  });

  test('only the chosen groups are kept', async () => {
    const layout = selectGroups(await buildLayout('Devanagari'), ['svara', 'numerals']);
    expect(layout.sections.map((s) => s.groups.map((g) => g.id))).toEqual([
      ['svara'],
      ['numerals']
    ]);
  });

  test('everything takes more pages than the default', async () => {
    const layout = await buildLayout('Devanagari');
    const opts = { mode: 'typing', paper: 'a4', alternates: true } as const;
    expect(pdfPageCount(layout, { ...opts, parts: ALL_PARTS })).toBeGreaterThan(1);
  });
});

test('file names', () => {
  expect(chartFileName({ script: 'Devanagari' }, 'pdf')).toBe('devanagari-typing-chart.pdf');
  expect(chartFileName({ script: 'Purna-Devanagari', compare: 'Harvard-Kyoto' }, 'png')).toBe(
    'purna-devanagari-vs-harvard-kyoto.png'
  );
});

test('pdf: the cross reference table points at the objects', () => {
  const image = { width: 2, height: 1, filter: 'DCTDecode' as const, data: new Uint8Array(4) };
  const bytes = buildPdf(
    [
      { width: 595.28, height: 841.89, image },
      { width: 595.28, height: 841.89, image }
    ],
    { title: 'Devanagari (a) \\ test ॐ' }
  );
  const text = new TextDecoder('latin1').decode(bytes);
  expect(text.startsWith('%PDF-1.4')).toBe(true);
  expect(text.trimEnd().endsWith('%%EOF')).toBe(true);
  expect(text).toContain('/Count 2');
  expect(text).toContain('/Title (Devanagari \\(a\\) \\\\ test ?)');

  const startxref = Number(text.match(/startxref\n(\d+)/)![1]);
  expect(text.slice(startxref, startxref + 4)).toBe('xref');
  const entries = [...text.slice(startxref).matchAll(/(\d{10}) 00000 n /g)].map((m) =>
    Number(m[1])
  );
  expect(entries.length).toBe(3 + 2 * 3);
  entries.forEach((offset, i) => {
    expect(text.slice(offset).startsWith(`${i + 1} 0 obj`)).toBe(true);
  });
});
