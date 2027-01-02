import type { Cell, Group, Layout, SectionId } from '../layout';

/**
 * The downloadable chart of the typing help: a compact, printable sheet of the letters (and
 * their keys, or their counterparts in the compared script), drawn on a canvas.
 *
 * This file is the pure part: which groups go in, where each card sits and how the blocks
 * are split into pages. Every length is in PDF points (1/72 inch). Drawing is in `draw.ts`.
 */

export type ChartFormat = 'png' | 'pdf';
export type ChartTheme = 'color' | 'mono';
export type PaperSize = 'a4' | 'letter';

export const PAPER: Record<PaperSize, { width: number; height: number; label: string }> = {
  a4: { width: 595.28, height: 841.89, label: 'A4' },
  letter: { width: 612, height: 792, label: 'Letter' }
};

export type ToneId = 'sky' | 'rose' | 'emerald' | 'violet' | 'amber' | 'fuchsia';

/** each group is coloured by what it holds, the same colours as the typing help */
export const toneIdOf = (section: string, group: string): ToneId => {
  if (section === 'svara') return 'sky';
  if (section === 'vyanjana') return group === 'conjuncts' ? 'emerald' : 'rose';
  if (section === 'other') return group === 'numerals' ? 'violet' : 'amber';
  return group === 'signs' ? 'sky' : 'fuchsia';
};

export const groupKey = (section: SectionId, group: string) => `${section}/${group}`;

/** What can be put in the chart, a few groups of the layout make one choice (the vargas) */
export type ChartPart = {
  id: string;
  label: string;
  /** `section/group` keys */
  groups: string[];
  /** in the default chart: the letters a learner needs, which fit on one page */
  default: boolean;
};

export const CHART_PARTS: ChartPart[] = [
  { id: 'svara', label: 'Svara (vowels)', groups: ['svara/svara'], default: true },
  {
    id: 'vargas',
    label: 'Vargas (ka to ma)',
    groups: ['ka', 'cha', 'Ta', 'ta', 'pa'].map((g) => `vyanjana/${g}`),
    default: true
  },
  {
    id: 'antahstha-ushma',
    label: 'Semivowels and sibilants',
    groups: ['vyanjana/antahstha', 'vyanjana/ushma'],
    default: true
  },
  // ळ, and the letters of the southern scripts (ழ ற ன)
  { id: 'additional', label: 'Additional consonants', groups: ['vyanjana/extra'], default: true },
  { id: 'conjuncts', label: 'Common conjuncts', groups: ['vyanjana/conjuncts'], default: true },
  { id: 'yogavaha', label: 'Ayogavāha', groups: ['other/yogavaha'], default: true },
  { id: 'numerals', label: 'Numerals', groups: ['other/numerals'], default: true },
  { id: 'nukta', label: 'Nukta forms', groups: ['vyanjana/nukta'], default: false },
  { id: 'symbols', label: 'Symbols', groups: ['other/symbols'], default: false },
  { id: 'punctuation', label: 'Punctuation', groups: ['other/punctuation'], default: false },
  { id: 'vedic', label: 'Vedic accents', groups: ['other/vedic'], default: false },
  { id: 'signs', label: 'Standalone mātrā signs', groups: ['special/signs'], default: false },
  { id: 'extra', label: 'Extra characters', groups: ['special/extra'], default: false },
  { id: 'unlisted', label: 'Other characters', groups: ['special/unlisted'], default: false }
];

const layoutGroupKeys = (layout: Layout) =>
  new Set(layout.sections.flatMap((s) => s.groups.map((g) => groupKey(s.id, g.id))));

/** The parts this layout has something for */
export const availableParts = (layout: Layout) => {
  const keys = layoutGroupKeys(layout);
  return CHART_PARTS.filter((p) => p.groups.some((g) => keys.has(g)));
};

export const DEFAULT_PARTS = CHART_PARTS.filter((p) => p.default).map((p) => p.id);

/** The layout with only the groups of the chosen parts */
export const selectGroups = (layout: Layout, parts: Iterable<string>): Layout => {
  const chosen = new Set(parts);
  const keys = new Set(CHART_PARTS.filter((p) => chosen.has(p.id)).flatMap((p) => p.groups));
  return {
    ...layout,
    sections: layout.sections
      .map((s) => ({
        ...s,
        groups: s.groups
          .filter((g) => keys.has(groupKey(s.id, g.id)))
          // the hint of the numerals is about a setting of the app
          .map((g) => (g.id === 'numerals' ? { ...g, hint: undefined } : g))
      }))
      .filter((s) => s.groups.length > 0)
  };
};

const slug = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

/** `devanagari-typing-chart.pdf`, `devanagari-vs-romanized.png` */
export const chartFileName = (layout: Pick<Layout, 'script' | 'compare'>, format: ChartFormat) =>
  (layout.compare
    ? `${slug(layout.script)}-vs-${slug(layout.compare)}`
    : `${slug(layout.script)}-typing-chart`) + `.${format}`;

// ---------------------------------------------------------------- geometry

export const MARGIN = 30;
export const HEADER_HEIGHT = 50;
export const FOOTER_HEIGHT = 18;
/** the most cards in a line */
export const COLS = 10;
/** width of the varga names before their rows */
const VARGA_LABEL = 46;
/** space between two groups side by side */
const GROUP_GAP = 14;
/** space between two cards */
export const CELL_GAP = 4;
const SECTION_TITLE = 20;
const GROUP_TITLE = 13;
const BLOCK_GAP = 8;
const SECTION_GAP = 10;
/** the letters of the right panel beside the vargas */
const PANEL_COLS = 4;

export type CellSize = { glyph: number; second: number; alternates: number; pad: number };
/** the rows of a card: the letter, then its key (or the compared letter), then the alternates */
export const CELL_ROWS: Record<ChartOptions['mode'], CellSize> = {
  typing: { glyph: 27, second: 13, alternates: 9, pad: 4 },
  compare: { glyph: 27, second: 21, alternates: 9, pad: 4 }
};

export type PlacedCell = {
  x: number;
  y: number;
  w: number;
  h: number;
  cell: Cell | null;
  tone: ToneId;
  /** the card has a line for the alternates */
  alternates_row: boolean;
};

export type PlacedText = {
  x: number;
  y: number;
  kind: 'section' | 'group' | 'varga';
  text: string;
  hint?: string;
  tone: ToneId;
  /** the varga name is centered on its row */
  h?: number;
  /** the width of the group under a group title, its hint stays in it */
  w?: number;
};

/** A piece of the chart which is never split between pages */
export type Block = {
  height: number;
  cells: PlacedCell[];
  texts: PlacedText[];
  gap_before: number;
};

export type ChartOptions = {
  mode: 'typing' | 'compare';
  alternates: boolean;
  paper: PaperSize;
};

const hasAlternates = (cells: (Cell | null)[], opts: ChartOptions) =>
  opts.alternates &&
  cells.some((c) =>
    opts.mode === 'typing'
      ? (c?.main.alternates.length ?? 0) > 0
      : (c?.other?.alternates?.length ?? 0) > 0
  );

const cellHeight = (opts: ChartOptions, alternates_row: boolean) => {
  const s = CELL_ROWS[opts.mode];
  return s.pad * 2 + s.glyph + s.second + (alternates_row ? s.alternates : 0);
};

/** The width of a card, so that the vargas, a gap and the right panel fill the page */
export const cellPitch = (paper: PaperSize) =>
  (PAPER[paper].width - 2 * MARGIN - VARGA_LABEL - GROUP_GAP + CELL_GAP) / (5 + PANEL_COLS);

/** The cards of a group in rows, as even as they can be (18 svaras: 2 rows of 9) */
const gridCols = (group: Group, max: number) => {
  if (group.columns) return group.columns;
  const n = Math.max(1, group.cells.length);
  const rows = Math.ceil(n / max);
  return Math.ceil(n / rows);
};

type GroupBox = { width: number; height: number; place: (x: number, y: number) => Block };

function groupBox(
  section: SectionId,
  group: Group,
  max_cols: number,
  with_title: boolean,
  opts: ChartOptions
): GroupBox {
  const pitch = cellPitch(opts.paper);
  const cols = gridCols(group, max_cols);
  const rows = Math.ceil(group.cells.length / cols);
  const alternates_row = hasAlternates(group.cells, opts);
  const h = cellHeight(opts, alternates_row);
  const tone = toneIdOf(section, group.id);
  const title_h = with_title ? GROUP_TITLE : 0;
  return {
    width: cols * pitch - CELL_GAP,
    height: title_h + rows * (h + CELL_GAP) - CELL_GAP,
    place: (x, y) => ({
      height: 0,
      gap_before: 0,
      texts: with_title
        ? [
            {
              x,
              y,
              kind: 'group',
              text: group.title,
              hint: group.hint,
              tone,
              w: cols * pitch - CELL_GAP
            }
          ]
        : [],
      cells: group.cells.map((cell, i) => ({
        x: x + (i % cols) * pitch,
        y: y + title_h + Math.floor(i / cols) * (h + CELL_GAP),
        w: pitch - CELL_GAP,
        h,
        cell,
        tone,
        alternates_row
      }))
    })
  };
}

const merge = (blocks: Block[], height: number, gap_before: number): Block => ({
  height,
  gap_before,
  cells: blocks.flatMap((b) => b.cells),
  texts: blocks.flatMap((b) => b.texts)
});

/** Groups side by side while they fit in the width, one block per line */
function flowBlocks(
  section: SectionId,
  section_title: string,
  groups: Group[],
  opts: ChartOptions
): Block[] {
  const width = PAPER[opts.paper].width - 2 * MARGIN;
  const max_cols = Math.max(1, Math.floor((width + CELL_GAP) / cellPitch(opts.paper)));
  const lines: { box: GroupBox }[][] = [];
  let line: { box: GroupBox }[] = [];
  let x = 0;
  for (const group of groups) {
    const box = groupBox(section, group, max_cols, group.title !== section_title, opts);
    if (line.length > 0 && x + box.width > width) {
      lines.push(line);
      line = [];
      x = 0;
    }
    line.push({ box });
    x += box.width + GROUP_GAP;
  }
  if (line.length) lines.push(line);

  return lines.map((items) => {
    let x = 0;
    const placed = items.map(({ box }) => {
      const b = box.place(x, 0);
      x += box.width + GROUP_GAP;
      return b;
    });
    return merge(placed, Math.max(...items.map((i) => i.box.height)), BLOCK_GAP);
  });
}

/** The vargas as a square with their names before the rows, the other consonants beside it */
function vyanjanaBlocks(title: string, groups: Group[], opts: ChartOptions): Block[] {
  const vargas = groups.filter((g) => g.columns);
  const rest = groups.filter((g) => !g.columns);
  if (vargas.length === 0) return flowBlocks('vyanjana', title, rest, opts);

  const pitch = cellPitch(opts.paper);
  const parts: Block[] = [];
  let y = 0;
  for (const group of vargas) {
    const box = groupBox('vyanjana', group, 5, false, opts);
    parts.push(box.place(VARGA_LABEL, y));
    parts.push({
      height: 0,
      gap_before: 0,
      cells: [],
      texts: [
        {
          x: 0,
          y,
          h: box.height,
          kind: 'varga',
          text: group.title,
          hint: group.hint,
          tone: 'rose'
        }
      ]
    });
    y += box.height + CELL_GAP;
  }
  const left_height = y - CELL_GAP;

  // the other consonants beside the vargas, a little longer than them at most
  const panel_x = VARGA_LABEL + 5 * pitch - CELL_GAP + GROUP_GAP;
  let py = 0;
  for (const group of rest) {
    const box = groupBox('vyanjana', group, PANEL_COLS, true, opts);
    parts.push(box.place(panel_x, py));
    py += box.height + BLOCK_GAP;
  }
  const height = Math.max(left_height, py - BLOCK_GAP);
  return [merge(parts, height, BLOCK_GAP)];
}

const shift = (block: Block, dy: number): Block => ({
  ...block,
  height: block.height + dy,
  cells: block.cells.map((c) => ({ ...c, y: c.y + dy })),
  texts: block.texts.map((t) => ({ ...t, y: t.y + dy }))
});

/** The blocks of the chart from top to bottom, x from the left margin, y from the block top */
export function chartBlocks(layout: Layout, opts: ChartOptions): Block[] {
  const blocks: Block[] = [];
  for (const section of layout.sections) {
    const section_blocks =
      section.id === 'vyanjana'
        ? vyanjanaBlocks(section.title, section.groups, opts)
        : flowBlocks(section.id, section.title, section.groups, opts);
    if (section_blocks.length === 0) continue;
    // the title of the section stays with its first line
    const [first, ...others] = section_blocks;
    const titled = shift(first, SECTION_TITLE);
    titled.texts.unshift({
      x: 0,
      y: 0,
      kind: 'section',
      text: section.title,
      hint: section.hint,
      tone: toneIdOf(section.id, section.groups[0]?.id ?? '')
    });
    titled.gap_before = blocks.length ? SECTION_GAP : 0;
    blocks.push(titled, ...others);
  }
  return blocks;
}

/**
 * A page of blocks, `y` from the top of the content (below the header). The content is
 * drawn at `scale`, a chart a little too long for a page is made smaller to fit on it.
 */
export type Page = { scale: number; blocks: { y: number; block: Block }[] };

export const CONTENT_TOP = MARGIN + HEADER_HEIGHT;
/** the smallest a chart is made to keep it on one page, below it the chart is split */
export const MIN_FIT_SCALE = 0.8;

const stack = (blocks: Block[]) => {
  let y = 0;
  return blocks.map((block, i) => {
    const start = i === 0 ? 0 : y + block.gap_before;
    y = start + block.height;
    return { y: start, block };
  });
};

/** The blocks on pages of `page_height`, or all on one page when there is no height */
export function paginate(blocks: Block[], page_height?: number): Page[] {
  const all = stack(blocks);
  if (page_height === undefined) return [{ scale: 1, blocks: all }];

  const room = page_height - CONTENT_TOP - FOOTER_HEIGHT - MARGIN;
  const last = all[all.length - 1];
  const total = last ? last.y + last.block.height : 0;
  if (total <= room) return [{ scale: 1, blocks: all }];
  if (total * MIN_FIT_SCALE <= room) return [{ scale: room / total, blocks: all }];

  const pages: Page[] = [];
  let page: Block[] = [];
  let y = 0;
  for (const block of blocks) {
    const start = page.length ? y + block.gap_before : 0;
    if (page.length > 0 && start + block.height > room) {
      pages.push({ scale: 1, blocks: stack(page) });
      page = [block];
      y = block.height;
      continue;
    }
    page.push(block);
    y = start + block.height;
  }
  if (page.length) pages.push({ scale: 1, blocks: stack(page) });
  return pages;
}

/** The height of a page which has all of its blocks (the image) */
export const contentHeight = (page: Page) => {
  const last = page.blocks[page.blocks.length - 1];
  const content = last ? (last.y + last.block.height) * page.scale : 0;
  return CONTENT_TOP + content + FOOTER_HEIGHT + MARGIN;
};

/** The number of pages the PDF would have, for the hint in the download menu */
export const pdfPageCount = (layout: Layout, opts: ChartOptions & { parts: string[] }) =>
  paginate(chartBlocks(selectGroups(layout, opts.parts), opts), PAPER[opts.paper].height).length;
