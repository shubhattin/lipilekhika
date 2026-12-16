import { displayText, isInvisible, type Layout } from '../layout';
import {
  CELL_ROWS,
  CONTENT_TOP,
  FOOTER_HEIGHT,
  HEADER_HEIGHT,
  MARGIN,
  PAPER,
  chartBlocks,
  contentHeight,
  paginate,
  selectGroups,
  type ChartFormat,
  type ChartOptions,
  type ChartTheme,
  type Page,
  type PlacedCell,
  type PlacedText,
  type ToneId
} from './chart_layout';
import { buildPdf, type PdfImage } from './pdf';

export type ExportOptions = ChartOptions & {
  format: ChartFormat;
  theme: ChartTheme;
  /** the chosen `CHART_PARTS` */
  parts: string[];
  /** CSS font families of the script and of the compared script */
  font: string;
  other_font: string;
};

const UI_FONT = '"Noto Sans Romanized", "Noto Sans", system-ui, sans-serif';
const MONO_FONT = 'ui-monospace, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace';

type Palette = { fill: string; border: string; glyph: string; accent: string };
const COLORS: Record<ToneId, Palette> = {
  sky: { fill: '#f0f9ff', border: '#bae6fd', glyph: '#0369a1', accent: '#0ea5e9' },
  rose: { fill: '#fff1f2', border: '#fecdd3', glyph: '#be123c', accent: '#f43f5e' },
  emerald: { fill: '#ecfdf5', border: '#a7f3d0', glyph: '#047857', accent: '#10b981' },
  violet: { fill: '#f5f3ff', border: '#ddd6fe', glyph: '#6d28d9', accent: '#8b5cf6' },
  amber: { fill: '#fffbeb', border: '#fde68a', glyph: '#b45309', accent: '#f59e0b' },
  fuchsia: { fill: '#fdf4ff', border: '#f5d0fe', glyph: '#a21caf', accent: '#d946ef' }
};
const MONO: Palette = { fill: '#ffffff', border: '#a1a1aa', glyph: '#000000', accent: '#27272a' };
const INK = '#18181b';
const SOFT_INK = '#3f3f46';
const MUTED = '#71717a';
const LINE = '#d4d4d8';

/** The resolved font family of a font class (`font-tamil` → `'Noto Sans Tamil', sans-serif`) */
export function fontFamilyOf(cls: string) {
  const el = document.createElement('span');
  el.className = cls;
  el.style.cssText = 'position:absolute;visibility:hidden;pointer-events:none';
  document.body.append(el);
  const family = getComputedStyle(el).fontFamily;
  el.remove();
  return family || 'sans-serif';
}

type Ctx = CanvasRenderingContext2D;

/** below it a group's hint is left out */
const MIN_HINT_SIZE = 5.5;

const font = (size: number, family: string, weight = 400) => `${weight} ${size}px ${family}`;

/** Sets the font at `size`, or smaller so that the text fits in `max_width` */
function fitFont(
  ctx: Ctx,
  text: string,
  family: string,
  size: number,
  max_width: number,
  weight = 400
) {
  ctx.font = font(size, family, weight);
  const width = ctx.measureText(text).width;
  if (width > max_width) {
    size = Math.max(4, size * (max_width / width));
    ctx.font = font(size, family, weight);
  }
  return size;
}

function roundRect(ctx: Ctx, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, r);
}

type DrawCtx = {
  ctx: Ctx;
  layout: Layout;
  opts: ExportOptions;
  palette: (tone: ToneId) => Palette;
};

function drawText(d: DrawCtx, t: PlacedText, x: number, y: number) {
  const { ctx } = d;
  const accent = d.palette(t.tone).accent;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  if (t.kind === 'section') {
    ctx.fillStyle = accent;
    ctx.beginPath();
    ctx.arc(x + 3.5, y + 8.5, 3.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = INK;
    ctx.font = font(12.5, UI_FONT, 700);
    ctx.fillText(t.text, x + 11, y + 13);
    if (t.hint) {
      const w = ctx.measureText(t.text).width;
      ctx.fillStyle = MUTED;
      ctx.font = font(8.5, UI_FONT);
      ctx.fillText(t.hint, x + 11 + w + 6, y + 13);
    }
  } else if (t.kind === 'group') {
    ctx.fillStyle = accent;
    roundRect(ctx, x, y + 1.5, 2, 8, 1);
    ctx.fill();
    ctx.fillStyle = INK;
    ctx.font = font(8.5, UI_FONT, 700);
    ctx.fillText(t.text, x + 5, y + 9);
    if (t.hint) {
      const w = ctx.measureText(t.text).width;
      // the hint stays over its own group: smaller when it is a little too long, else left out
      const room = (t.w ?? Infinity) - (5 + w + 4);
      const size = fitFont(ctx, t.hint, UI_FONT, 7, room);
      if (size >= MIN_HINT_SIZE) {
        ctx.fillStyle = MUTED;
        ctx.fillText(t.hint, x + 5 + w + 4, y + 9);
      }
    }
  } else {
    const mid = y + (t.h ?? 0) / 2;
    ctx.fillStyle = accent;
    roundRect(ctx, x, mid - 9, 2, 18, 1);
    ctx.fill();
    ctx.fillStyle = INK;
    fitFont(ctx, t.text, UI_FONT, 8, 40, 700);
    ctx.fillText(t.text, x + 5, mid - 1);
    if (t.hint) {
      ctx.fillStyle = MUTED;
      fitFont(ctx, t.hint, UI_FONT, 6.5, 40);
      ctx.fillText(t.hint, x + 5, mid + 7.5);
    }
  }
}

/** One line of small text, dropping the items which do not fit */
function fitList(ctx: Ctx, items: string[], max_width: number) {
  const shown: string[] = [];
  for (const [i, item] of items.entries()) {
    // room for the " …" too while more items are left
    const next = [...shown, item].join('  ') + (i < items.length - 1 ? ' …' : '');
    if (ctx.measureText(next).width > max_width) break;
    shown.push(item);
  }
  if (shown.length === 0 && items.length) return items[0];
  return shown.length < items.length ? shown.join('  ') + ' …' : shown.join('  ');
}

function drawCell(d: DrawCtx, p: PlacedCell, x: number, y: number) {
  const { ctx, opts } = d;
  if (!p.cell) {
    ctx.save();
    ctx.setLineDash([2, 2]);
    ctx.strokeStyle = LINE;
    ctx.lineWidth = 0.6;
    roundRect(ctx, x + 0.3, y + 0.3, p.w - 0.6, p.h - 0.6, 4);
    ctx.stroke();
    ctx.restore();
    return;
  }
  const { cell } = p;
  const palette = d.palette(p.tone);
  const rows = CELL_ROWS[opts.mode];
  const inner = p.w - 6;
  const cx = x + p.w / 2;

  ctx.fillStyle = palette.fill;
  ctx.strokeStyle = palette.border;
  ctx.lineWidth = 0.75;
  roundRect(ctx, x + 0.375, y + 0.375, p.w - 0.75, p.h - 0.75, 4);
  ctx.fill();
  ctx.stroke();

  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';

  // the letter, with its mAtrA sign
  let row_y = y + rows.pad;
  const glyph_base = row_y + rows.glyph * 0.72;
  if (isInvisible(cell.main.text)) {
    ctx.fillStyle = MUTED;
    fitFont(ctx, cell.label ?? '?', UI_FONT, 7, inner, 700);
    ctx.fillText(cell.label ?? '?', cx, row_y + rows.glyph / 2 + 2.5);
  } else {
    const main = displayText(cell.main.text);
    const sign = cell.sign ? displayText(cell.sign.text) : '';
    const gap = sign ? 4 : 0;
    ctx.font = font(19, opts.font);
    const w_main = ctx.measureText(main).width;
    const w_sign = sign ? ctx.measureText(sign).width : 0;
    const total = w_main + gap + w_sign;
    const scale = total > inner ? inner / total : 1;
    const size = 19 * scale;
    ctx.font = font(size, opts.font);
    ctx.fillStyle = palette.glyph;
    const left = cx - (total * scale) / 2;
    ctx.textAlign = 'left';
    ctx.fillText(main, left, glyph_base);
    if (sign) {
      ctx.globalAlpha = 0.7;
      ctx.fillText(sign, left + (w_main + gap) * scale, glyph_base);
      ctx.globalAlpha = 1;
    }
    ctx.textAlign = 'center';
  }
  row_y += rows.glyph;

  // the key, or the letter of the compared script
  let alternates: string[] = [];
  let alt_font = MONO_FONT;
  if (opts.mode === 'typing') {
    const key = cell.main.primary ?? '';
    const size = fitFont(ctx, key, MONO_FONT, 8.5, inner - 6, 700);
    const kw = Math.min(inner, ctx.measureText(key).width + 7);
    const kh = 11.5;
    ctx.fillStyle = '#f4f4f5';
    ctx.strokeStyle = '#a1a1aa';
    ctx.lineWidth = 0.6;
    roundRect(ctx, cx - kw / 2, row_y, kw, kh, 2);
    ctx.fill();
    ctx.stroke();
    // the thicker lower edge of a key
    ctx.beginPath();
    ctx.moveTo(cx - kw / 2 + 1.5, row_y + kh);
    ctx.lineTo(cx + kw / 2 - 1.5, row_y + kh);
    ctx.lineWidth = 1.2;
    ctx.stroke();
    ctx.fillStyle = INK;
    ctx.fillText(key, cx, row_y + kh / 2 + size * 0.36);
    alternates = cell.main.alternates;
  } else {
    ctx.strokeStyle = LINE;
    ctx.lineWidth = 0.6;
    ctx.beginPath();
    ctx.moveTo(cx - 9, row_y);
    ctx.lineTo(cx + 9, row_y);
    ctx.stroke();
    const text = cell.other?.text ? displayText(cell.other.text) : '—';
    const sign = cell.other?.sign ? displayText(cell.other.sign) : '';
    const full = sign ? `${text} ${sign}` : text;
    ctx.fillStyle = cell.other?.text ? SOFT_INK : MUTED;
    fitFont(ctx, full, opts.other_font, 15, inner);
    ctx.fillText(full, cx, row_y + rows.second * 0.72);
    alternates = cell.other?.alternates ?? [];
    alt_font = opts.other_font;
  }
  row_y += rows.second;

  if (p.alternates_row && opts.alternates && alternates.length) {
    ctx.fillStyle = MUTED;
    ctx.font = font(opts.mode === 'typing' ? 6.8 : 7.5, alt_font);
    ctx.fillText(fitList(ctx, alternates, inner), cx, row_y + 7.5);
  }
}

function drawPage(d: DrawCtx, page: Page, index: number, count: number, height: number) {
  const { ctx, layout, opts } = d;
  const width = PAPER[opts.paper].width;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);

  // header
  const right = width - MARGIN;
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'left';
  ctx.fillStyle = INK;
  const title = layout.compare ? `${layout.script}  –  ${layout.compare}` : layout.script;
  fitFont(ctx, title, UI_FONT, 19, width - 2 * MARGIN - 110, 700);
  ctx.fillText(title, MARGIN, MARGIN + 17);
  ctx.fillStyle = MUTED;
  ctx.font = font(8.5, UI_FONT);
  const subtitle = layout.compare
    ? `Each letter of ${layout.script} with the same letter in ${layout.compare} below it`
    : `Typing chart: type the key shown under a letter to get it`;
  ctx.fillText(index > 0 ? `${subtitle} (continued)` : subtitle, MARGIN, MARGIN + 31);

  ctx.textAlign = 'right';
  ctx.fillStyle = INK;
  ctx.font = font(10, UI_FONT, 700);
  ctx.fillText('Lipi Lekhika', right, MARGIN + 13);
  ctx.fillStyle = MUTED;
  ctx.font = font(7.5, UI_FONT);
  ctx.fillText('lipilekhika.in', right, MARGIN + 24);

  ctx.strokeStyle = LINE;
  ctx.lineWidth = 0.6;
  ctx.beginPath();
  ctx.moveTo(MARGIN, MARGIN + HEADER_HEIGHT - 12);
  ctx.lineTo(right, MARGIN + HEADER_HEIGHT - 12);
  ctx.stroke();

  ctx.save();
  // a chart made smaller to fit on the page stays in the middle
  const content_width = width - 2 * MARGIN;
  ctx.translate(MARGIN + (content_width * (1 - page.scale)) / 2, CONTENT_TOP);
  ctx.scale(page.scale, page.scale);
  for (const { y, block } of page.blocks) {
    for (const t of block.texts) drawText(d, t, t.x, y + t.y);
    for (const c of block.cells) drawCell(d, c, c.x, y + c.y);
  }
  ctx.restore();

  // footer
  const footer_y = height - MARGIN - FOOTER_HEIGHT + 12;
  ctx.textAlign = 'left';
  ctx.fillStyle = MUTED;
  ctx.font = font(7, UI_FONT);
  const note =
    opts.mode === 'typing'
      ? opts.alternates
        ? 'Keys are case sensitive. The smaller keys under a letter type it too.'
        : 'Keys are case sensitive.'
      : '';
  if (note) ctx.fillText(note, MARGIN, footer_y);
  if (count > 1) {
    ctx.textAlign = 'right';
    ctx.fillText(`${index + 1} / ${count}`, right, footer_y);
  }
}

/** Every text of the chart with its font, so that the fonts (and their subsets) are loaded */
async function loadFonts(layout: Layout, opts: ExportOptions) {
  const main: string[] = [];
  const other: string[] = [];
  const ui: string[] = [layout.script, layout.compare ?? '', 'Lipi Lekhika'];
  for (const section of layout.sections) {
    ui.push(section.title, section.hint ?? '');
    for (const group of section.groups) {
      ui.push(group.title, group.hint ?? '');
      for (const cell of group.cells) {
        if (!cell) continue;
        main.push(displayText(cell.main.text), cell.sign ? displayText(cell.sign.text) : '');
        if (cell.other) {
          other.push(cell.other.text, cell.other.sign ?? '', ...(cell.other.alternates ?? []));
        }
      }
    }
  }
  const load = (family: string, texts: string[], weight = 400) =>
    document.fonts.load(font(20, family, weight), texts.join('') || 'a').catch(() => []);
  await Promise.all([
    load(opts.font, main),
    load(opts.other_font, other),
    load(UI_FONT, ui),
    load(UI_FONT, ui, 700)
  ]);
  await document.fonts.ready;
}

/** The largest canvas every browser draws (iOS Safari stops at 16 megapixels) */
const MAX_PIXELS = 16_000_000;

function pageCanvas(
  d_opts: Omit<DrawCtx, 'ctx'>,
  page: Page,
  i: number,
  count: number,
  height: number,
  scale: number
) {
  const width = PAPER[d_opts.opts.paper].width;
  scale = Math.min(scale, Math.sqrt(MAX_PIXELS / (width * height)));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas is not available');
  ctx.scale(canvas.width / width, canvas.height / height);
  drawPage({ ...d_opts, ctx }, page, i, count, height);
  return canvas;
}

const toBlob = (canvas: HTMLCanvasElement, type: string, quality?: number) =>
  new Promise<Blob>((resolve, reject) =>
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error('Could not encode the image'))),
      type,
      quality
    )
  );

/** The page as a PDF image: lossless RGB when the browser can deflate, a JPEG when not */
async function pdfImage(canvas: HTMLCanvasElement): Promise<PdfImage> {
  const { width, height } = canvas;
  if (typeof CompressionStream !== 'undefined') {
    const rgba = canvas.getContext('2d')!.getImageData(0, 0, width, height).data;
    const rgb = new Uint8Array(width * height * 3);
    for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) {
      rgb[j] = rgba[i];
      rgb[j + 1] = rgba[i + 1];
      rgb[j + 2] = rgba[i + 2];
    }
    const stream = new Blob([rgb]).stream().pipeThrough(new CompressionStream('deflate'));
    const data = new Uint8Array(await new Response(stream).arrayBuffer());
    return { width, height, filter: 'FlateDecode', data };
  }
  const jpeg = await toBlob(canvas, 'image/jpeg', 0.95);
  return { width, height, filter: 'DCTDecode', data: new Uint8Array(await jpeg.arrayBuffer()) };
}

async function prepare(full_layout: Layout, opts: ExportOptions) {
  const layout = selectGroups(full_layout, opts.parts);
  const blocks = chartBlocks(layout, opts);
  await loadFonts(layout, opts);
  const palette = (tone: ToneId) => (opts.theme === 'mono' ? MONO : COLORS[tone]);
  return { blocks, d_opts: { layout, opts, palette } };
}

/** The image is all of the chart on one page, as long as it needs to be */
const imageHeight = (page: Page, paper: ExportOptions['paper']) =>
  Math.max(contentHeight(page), PAPER[paper].width * 0.5);

/** The chart of the layout as a PNG or a PDF file */
export async function renderChart(full_layout: Layout, opts: ExportOptions): Promise<Blob> {
  const { blocks, d_opts } = await prepare(full_layout, opts);

  if (opts.format === 'png') {
    const [page] = paginate(blocks);
    return toBlob(pageCanvas(d_opts, page, 0, 1, imageHeight(page, opts.paper), 3), 'image/png');
  }

  const { width, height } = PAPER[opts.paper];
  const pages = paginate(blocks, height);
  const images: PdfImage[] = [];
  // one page at a time, so that only one large canvas is held
  for (let i = 0; i < pages.length; i++) {
    images.push(await pdfImage(pageCanvas(d_opts, pages[i], i, pages.length, height, 4)));
  }
  const title = d_opts.layout.compare
    ? `${d_opts.layout.script} - ${d_opts.layout.compare} chart`
    : `${d_opts.layout.script} typing chart`;
  const pdf = buildPdf(
    images.map((image) => ({ width, height, image })),
    { title, creator: 'Lipi Lekhika (lipilekhika.in)' }
  );
  return new Blob([pdf as BlobPart], { type: 'application/pdf' });
}

/**
 * The chart as it will be downloaded, for the preview: the image, or each page of the PDF,
 * drawn at screen resolution.
 */
export async function renderPreview(full_layout: Layout, opts: ExportOptions): Promise<Blob[]> {
  const { blocks, d_opts } = await prepare(full_layout, opts);
  // the size the preview shows a page at (up to `max-w-2xl`), in the screen's pixels, so it
  // stays sharp on a HiDPI screen
  const shown = Math.min(window.innerWidth - 40, 672) * (window.devicePixelRatio || 1);
  const scale = Math.min(4, Math.max(1.5, shown / PAPER[opts.paper].width));
  if (opts.format === 'png') {
    const [page] = paginate(blocks);
    const canvas = pageCanvas(d_opts, page, 0, 1, imageHeight(page, opts.paper), scale);
    return [await toBlob(canvas, 'image/png')];
  }
  const { height } = PAPER[opts.paper];
  const pages = paginate(blocks, height);
  const out: Blob[] = [];
  for (let i = 0; i < pages.length; i++) {
    out.push(
      await toBlob(pageCanvas(d_opts, pages[i], i, pages.length, height, scale), 'image/png')
    );
  }
  return out;
}

export function downloadBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
