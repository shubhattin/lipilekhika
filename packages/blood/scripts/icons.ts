// Makes `parivartaka/src/icons.blood`: the icons that the GPUI app uses (Lucide, ISC license), as curves.
//   bun scripts/icons.ts DIR      the folder with the SVG files (`assets/icons` of the crate `gpui-kit-assets`)
//
// `ui` has no icons of its own on Linux (it writes a Unicode character instead), but it can draw curves. So
// every line, circle and arc becomes cubic Bezier curves of 8 numbers.
import { join } from 'node:path';

const ICONS = [
  'sun',
  'moon',
  'keyboard',
  'keyboard-off',
  'settings',
  'copy',
  'check',
  'download',
  'folder-open',
  'arrow-left-right',
  'chevron-down',
  'chevron-right',
  'x',
  'undo-2',
  'refresh-cw',
  'info',
  'search'
];
type Curve = number[];

const line = (x0: number, y0: number, x1: number, y1: number): Curve => {
  const at = (t: number) => [x0 + (x1 - x0) * t, y0 + (y1 - y0) * t];
  return [x0, y0, ...at(1 / 3), ...at(2 / 3), x1, y1];
};

/** An arc around a center, in parts of at most a quarter turn */
function arc(cx: number, cy: number, rx: number, ry: number, from: number, sweep: number): Curve[] {
  const parts = Math.ceil(Math.abs(sweep) / (Math.PI / 2) - 1e-6);
  const step = sweep / parts;
  const k = (4 / 3) * Math.tan(step / 4);
  return Array.from({ length: parts }, (_, i) => {
    const [a, b] = [from + i * step, from + (i + 1) * step];
    const [ca, sa, cb, sb] = [Math.cos(a), Math.sin(a), Math.cos(b), Math.sin(b)];
    return [
      cx + rx * ca,
      cy + ry * sa,
      cx + rx * (ca - k * sa),
      cy + ry * (sa + k * ca),
      cx + rx * (cb + k * sb),
      cy + ry * (sb - k * cb),
      cx + rx * cb,
      cy + ry * sb
    ];
  });
}

/** An arc of an SVG path, by its two ends (https://www.w3.org/TR/SVG/implnote.html, no rotation) */
function path_arc(
  x0: number,
  y0: number,
  r: number[],
  large: number,
  sweep: number,
  x1: number,
  y1: number
) {
  let [rx, ry] = r;
  const [dx, dy] = [(x0 - x1) / 2, (y0 - y1) / 2];
  const scale = Math.sqrt((dx / rx) ** 2 + (dy / ry) ** 2);
  if (scale > 1) [rx, ry] = [rx * scale, ry * scale];
  const d = (rx * dy) ** 2 + (ry * dx) ** 2;
  const f = (large === sweep ? -1 : 1) * Math.sqrt(Math.max(0, ((rx * ry) ** 2 - d) / d));
  const [cx1, cy1] = [(f * rx * dy) / ry, (-f * ry * dx) / rx];
  const from = Math.atan2((dy - cy1) / ry, (dx - cx1) / rx);
  let turn = Math.atan2((-dy - cy1) / ry, (-dx - cx1) / rx) - from;
  if (sweep && turn < 0) turn += 2 * Math.PI;
  if (!sweep && turn > 0) turn -= 2 * Math.PI;
  return arc(cx1 + (x0 + x1) / 2, cy1 + (y0 + y1) / 2, rx, ry, from, turn);
}

function path(d: string): Curve[] {
  const curves: Curve[] = [];
  let [x, y, start_x, start_y] = [0, 0, 0, 0];
  for (const [, letter, text] of d.matchAll(/([a-zA-Z])([^a-zA-Z]*)/g)) {
    const op = letter.toUpperCase();
    // (the two flags of an arc can be written without a space after them)
    const number = /-?(?:\d+\.?\d*|\.\d+)/y;
    const numbers: number[] = [];
    for (let i = 0; i < text.length;) {
      if (/[\s,]/.test(text[i])) {
        i++;
        continue;
      }
      if (op === 'A' && [3, 4].includes(numbers.length % 7)) {
        numbers.push(+text[i++]);
        continue;
      }
      number.lastIndex = i;
      const found = number.exec(text);
      if (!found) throw new Error(`path ${d}`);
      numbers.push(+found[0]);
      i = number.lastIndex;
    }
    const count = { M: 2, L: 2, H: 1, V: 1, C: 6, S: 4, A: 7, Z: 0 }[op];
    if (count === undefined) throw new Error(`command ${letter}`);
    const go = (nx: number, ny: number) => {
      curves.push(line(x, y, nx, ny));
      [x, y] = [nx, ny];
    };
    if (op === 'Z') {
      if (x !== start_x || y !== start_y) go(start_x, start_y);
      continue;
    }
    for (let i = 0; i < numbers.length; i += count) {
      const n = numbers.slice(i, i + count);
      const [ox, oy] = letter === op ? [0, 0] : [x, y];
      if (op === 'M' && i === 0)
        [x, y, start_x, start_y] = [n[0] + ox, n[1] + oy, n[0] + ox, n[1] + oy];
      else if (op === 'M' || op === 'L') go(n[0] + ox, n[1] + oy);
      else if (op === 'H') go(n[0] + ox, y);
      else if (op === 'V') go(x, n[0] + oy);
      else if (op === 'A') {
        const [nx, ny] = [n[5] + ox, n[6] + oy];
        curves.push(...path_arc(x, y, [n[0], n[1]], n[3], n[4], nx, ny));
        [x, y] = [nx, ny];
      } else {
        const last = curves.at(-1)!;
        const c =
          op === 'C'
            ? n.map((v, j) => v + (j % 2 ? oy : ox))
            : [2 * x - last[4], 2 * y - last[5], ...n.map((v, j) => v + (j % 2 ? oy : ox))];
        curves.push([x, y, ...c]);
        [x, y] = [c[4], c[5]];
      }
    }
  }
  return curves;
}

function read(svg: string): Curve[] {
  const curves: Curve[] = [];
  for (const [, tag, list] of svg.matchAll(
    /<(path|circle|rect|line|polyline|polygon)\b([^>]*)>/g
  )) {
    const at = Object.fromEntries(
      [...list.matchAll(/([\w-]+)="([^"]*)"/g)].map((m) => [m[1], m[2]])
    );
    if (tag === 'path') curves.push(...path(at.d));
    else if (tag === 'circle') curves.push(...arc(+at.cx, +at.cy, +at.r, +at.r, 0, 2 * Math.PI));
    else if (tag === 'line') curves.push(line(+at.x1, +at.y1, +at.x2, +at.y2));
    else if (tag === 'rect') {
      const [x, y, w, h, r] = [+(at.x ?? 0), +(at.y ?? 0), +at.width, +at.height, +(at.rx ?? 0)];
      curves.push(
        ...path(
          `M${x + r} ${y}H${x + w - r}A${r} ${r} 0 0 1 ${x + w} ${y + r}V${y + h - r}` +
            `A${r} ${r} 0 0 1 ${x + w - r} ${y + h}H${x + r}A${r} ${r} 0 0 1 ${x} ${y + h - r}V${y + r}A${r} ${r} 0 0 1 ${x + r} ${y}`
        )
      );
    } else throw new Error(tag);
  }
  return curves;
}

const name = (icon: string) =>
  icon
    .split('-')
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join('')
    .replace(/^X$/, 'Cross');
const number = (n: number) => {
  const s = String(Math.round(n * 1000) / 1000);
  return s === '-0' ? '0.0' : s.includes('.') ? s : s + '.0';
};
const all: Curve[] = [];
const ends: number[] = [];
for (const icon of ICONS) {
  all.push(...read(await Bun.file(join(process.argv[2], `${icon}.svg`)).text()));
  ends.push(all.length);
}
const rows = all.map((curve) => `    ${curve.map(number).join(', ')},`).join('\n');
await Bun.write(
  join(import.meta.dir, '../parivartaka/src/icons.blood'),
  `/// Generated by \`scripts/icons.ts\`. Lucide icons, ISC license, https://lucide.dev
namespace parivartaka

@derive(Copy, Eq)
pub enum Icon { ${ICONS.map(name).join(', ')} }

/// The place of an icon in \`ICON_ENDS\`
fn icon_place(icon: Icon) -> u64 {
    match icon {
${ICONS.map((icon, i) => `        .${name(icon)} => ${i}`).join('\n')}
    }
}

/// Where the curves of an icon end, they start where the ones before it end
const ICON_ENDS: [u64; ${ICONS.length}] = [${ends.join(', ')}]

/// Cubic Bezier curves in a box of 24 by 24: x and y of the start, the two control points and the end
const ICON_CURVES: [f32; ${all.length * 8}] = [
${rows}
]
`
);
console.log(`${ICONS.length} icons, ${all.length} curves`);
