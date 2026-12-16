//! Draws the chart, the same as the web app's `chart/draw.ts`: shapes with `tiny-skia`, the text
//! shaped and rasterized with `cosmic-text` from the bundled script fonts, so the chart looks the
//! same on every system. The image is saved as a PNG, or put on the pages of a PDF.

use super::pdf::{PdfPage, build_pdf, compress_rgb};
use super::{
  CONTENT_TOP, ChartFormat, ChartMode, ChartOptions, ChartTheme, FOOTER_HEIGHT, HEADER_HEIGHT,
  MARGIN, Page, PlacedCell, PlacedText, TextKind, ToneId, cell_rows, chart_blocks, content_height,
  paginate, select_groups,
};
use crate::data::script_font_family;
use crate::ui::typing_help::layout::{Layout, display_text, is_invisible};
use cosmic_text::{Attrs, Buffer, Family, FontSystem, Metrics, Shaping, SwashCache};
use std::sync::{LazyLock, Mutex};
use tiny_skia::{FillRule, Paint, Path, PathBuilder, Pixmap, Rect, Stroke, StrokeDash, Transform};

#[derive(Debug, Clone)]
pub struct ExportOptions {
  pub chart: ChartOptions,
  pub format: ChartFormat,
  pub theme: ChartTheme,
  /// the chosen `CHART_PARTS`
  pub parts: Vec<&'static str>,
}

type Rgb = [u8; 3];

#[derive(Clone, Copy)]
struct Palette {
  fill: Rgb,
  border: Rgb,
  glyph: Rgb,
  accent: Rgb,
}

const fn hex(v: u32) -> Rgb {
  [(v >> 16) as u8, (v >> 8) as u8, v as u8]
}

fn colors(tone: ToneId) -> Palette {
  let p = |fill, border, glyph, accent| Palette {
    fill: hex(fill),
    border: hex(border),
    glyph: hex(glyph),
    accent: hex(accent),
  };
  match tone {
    ToneId::Sky => p(0xf0f9ff, 0xbae6fd, 0x0369a1, 0x0ea5e9),
    ToneId::Rose => p(0xfff1f2, 0xfecdd3, 0xbe123c, 0xf43f5e),
    ToneId::Emerald => p(0xecfdf5, 0xa7f3d0, 0x047857, 0x10b981),
    ToneId::Violet => p(0xf5f3ff, 0xddd6fe, 0x6d28d9, 0x8b5cf6),
    ToneId::Amber => p(0xfffbeb, 0xfde68a, 0xb45309, 0xf59e0b),
    ToneId::Fuchsia => p(0xfdf4ff, 0xf5d0fe, 0xa21caf, 0xd946ef),
  }
}

const MONO: Palette = Palette {
  fill: hex(0xffffff),
  border: hex(0xa1a1aa),
  glyph: hex(0x000000),
  accent: hex(0x27272a),
};
const WHITE: Rgb = hex(0xffffff);
const INK: Rgb = hex(0x18181b);
const SOFT_INK: Rgb = hex(0x3f3f46);
const MUTED: Rgb = hex(0x71717a);
const LINE: Rgb = hex(0xd4d4d8);
const KEY_FILL: Rgb = hex(0xf4f4f5);
const KEY_BORDER: Rgb = hex(0xa1a1aa);

const UI_FONT: &str = "Noto Sans";
/// below it a group's hint is left out
const MIN_HINT_SIZE: f32 = 5.5;

/// The fonts and the glyph cache, shared by every chart (made once, on the first chart)
struct Engine {
  fonts: FontSystem,
  cache: SwashCache,
  /// the monospace family of the keys, where `I` and `l` look apart
  mono: String,
}

/// The monospace families tried for the keys (none is bundled), the first installed one is used
const MONO_FONTS: &[&str] = &[
  "Cascadia Mono",
  "Consolas",
  "SF Mono",
  "Menlo",
  "DejaVu Sans Mono",
  "Noto Sans Mono",
  "Liberation Mono",
  "Ubuntu Mono",
  "Courier New",
];

static ENGINE: LazyLock<Mutex<Engine>> = LazyLock::new(|| {
  let mut db = cosmic_text::fontdb::Database::new();
  for font in crate::ui::assets::FONTS {
    db.load_font_source(cosmic_text::fontdb::Source::Binary(std::sync::Arc::new(
      *font,
    )));
  }
  // only for a monospace font: every text names its bundled family
  db.load_system_fonts();
  let mono = MONO_FONTS
    .iter()
    .find(|name| {
      db.faces()
        .any(|face| face.families.iter().any(|(family, _)| family == *name))
    })
    .map_or(UI_FONT, |name| *name)
    .to_string();
  Mutex::new(Engine {
    fonts: FontSystem::new_with_locale_and_db("en-US".into(), db),
    cache: SwashCache::new(),
    mono,
  })
});

#[derive(Clone, Copy, PartialEq, Eq)]
enum Align {
  Left,
  Center,
  Right,
}

/// A text to draw: lengths in points
struct Text<'a> {
  text: &'a str,
  family: &'a str,
  size: f32,
  bold: bool,
  color: Rgb,
  alpha: f32,
}

impl<'a> Text<'a> {
  fn new(text: &'a str, family: &'a str, size: f32) -> Self {
    Self {
      text,
      family,
      size,
      bold: false,
      color: INK,
      alpha: 1.,
    }
  }
  fn bold(mut self) -> Self {
    self.bold = true;
    self
  }
  fn color(mut self, color: Rgb) -> Self {
    self.color = color;
    self
  }
  fn alpha(mut self, alpha: f32) -> Self {
    self.alpha = alpha;
    self
  }
}

/// A page being drawn, in points: `(tx, ty)` and `k` place the content, `scale` is the pixels
/// per point
struct Canvas<'e> {
  pix: Pixmap,
  scale: f32,
  tx: f32,
  ty: f32,
  k: f32,
  engine: &'e mut Engine,
}

fn paint(color: Rgb, alpha: f32) -> Paint<'static> {
  let mut paint = Paint::default();
  paint.set_color_rgba8(color[0], color[1], color[2], (alpha * 255.).round() as u8);
  paint.anti_alias = true;
  paint
}

fn round_rect_path(x: f32, y: f32, w: f32, h: f32, r: f32) -> Option<Path> {
  let r = r.min(w / 2.).min(h / 2.);
  // the control points of a quarter circle as a cubic
  let c = r * 0.447_715;
  let mut pb = PathBuilder::new();
  pb.move_to(x + r, y);
  pb.line_to(x + w - r, y);
  pb.cubic_to(x + w - c, y, x + w, y + c, x + w, y + r);
  pb.line_to(x + w, y + h - r);
  pb.cubic_to(x + w, y + h - c, x + w - c, y + h, x + w - r, y + h);
  pb.line_to(x + r, y + h);
  pb.cubic_to(x + c, y + h, x, y + h - c, x, y + h - r);
  pb.line_to(x, y + r);
  pb.cubic_to(x, y + c, x + c, y, x + r, y);
  pb.close();
  pb.finish()
}

impl Canvas<'_> {
  fn transform(&self) -> Transform {
    let s = self.k * self.scale;
    Transform::from_row(s, 0., 0., s, self.tx * self.scale, self.ty * self.scale)
  }

  fn fill_rect(&mut self, x: f32, y: f32, w: f32, h: f32, color: Rgb) {
    if let Some(rect) = Rect::from_xywh(x, y, w, h) {
      let t = self.transform();
      self.pix.fill_rect(rect, &paint(color, 1.), t, None);
    }
  }

  fn round_rect(
    &mut self,
    (x, y, w, h): (f32, f32, f32, f32),
    r: f32,
    fill: Option<Rgb>,
    stroke: Option<(Rgb, f32, bool)>,
  ) {
    let Some(path) = round_rect_path(x, y, w, h, r) else {
      return;
    };
    let t = self.transform();
    if let Some(fill) = fill {
      self
        .pix
        .fill_path(&path, &paint(fill, 1.), FillRule::Winding, t, None);
    }
    if let Some((color, width, dashed)) = stroke {
      let stroke = Stroke {
        width,
        dash: if dashed {
          StrokeDash::new(vec![2., 2.], 0.)
        } else {
          None
        },
        ..Stroke::default()
      };
      self
        .pix
        .stroke_path(&path, &paint(color, 1.), &stroke, t, None);
    }
  }

  fn line(&mut self, from: (f32, f32), to: (f32, f32), color: Rgb, width: f32) {
    let mut pb = PathBuilder::new();
    pb.move_to(from.0, from.1);
    pb.line_to(to.0, to.1);
    if let Some(path) = pb.finish() {
      let stroke = Stroke {
        width,
        ..Stroke::default()
      };
      let t = self.transform();
      self
        .pix
        .stroke_path(&path, &paint(color, 1.), &stroke, t, None);
    }
  }

  fn circle(&mut self, cx: f32, cy: f32, r: f32, color: Rgb) {
    if let Some(path) = PathBuilder::from_circle(cx, cy, r) {
      let t = self.transform();
      self
        .pix
        .fill_path(&path, &paint(color, 1.), FillRule::Winding, t, None);
    }
  }

  /// The pixels per point of the text
  fn text_scale(&self) -> f32 {
    self.k * self.scale
  }

  fn shape(&mut self, text: &Text) -> Buffer {
    let px = text.size * self.text_scale();
    let mut buffer = Buffer::new(&mut self.engine.fonts, Metrics::new(px, px * 1.5));
    buffer.set_size(None, None);
    let attrs = Attrs::new().family(Family::Name(text.family));
    buffer.set_text(text.text, &attrs, Shaping::Advanced, None);
    buffer.shape_until_scroll(&mut self.engine.fonts, false);
    buffer
  }

  /// The width of a text in points
  fn measure(&mut self, text: &Text) -> f32 {
    let buffer = self.shape(text);
    let px: f32 = buffer.layout_runs().map(|r| r.line_w).fold(0., f32::max);
    px / self.text_scale()
  }

  /// The size which makes the text fit in `max_width` (at most its own size)
  fn fit(&mut self, text: Text<'_>, max_width: f32) -> f32 {
    let width = self.measure(&text);
    if width > max_width {
      (text.size * max_width / width).max(3.)
    } else {
      text.size
    }
  }

  /// Draws a text with its baseline at `y`, returns its width in points
  fn text(&mut self, text: &Text, x: f32, y: f32, align: Align) -> f32 {
    let mut buffer = self.shape(text);
    let s = self.text_scale();
    let (line_w, line_y) = buffer
      .layout_runs()
      .next()
      .map_or((0., 0.), |r| (r.line_w, r.line_y));
    let left_pt = match align {
      Align::Left => x,
      Align::Center => x - line_w / s / 2.,
      Align::Right => x - line_w / s,
    };
    let ox = (self.tx + left_pt * self.k) * self.scale;
    let oy = (self.ty + y * self.k) * self.scale - line_y;
    let (w, h) = (self.pix.width() as i32, self.pix.height() as i32);
    let color = text.color;
    let alpha = text.alpha;
    // the bundled fonts have no bold, a second pass a little to the right makes it
    let passes: &[f32] = if text.bold {
      &[0., (text.size * s * 0.045).max(0.6)]
    } else {
      &[0.]
    };
    let Engine { fonts, cache, .. } = &mut *self.engine;
    let data = self.pix.data_mut();
    for dx in passes {
      buffer.draw(
        fonts,
        cache,
        cosmic_text::Color::rgb(0, 0, 0),
        |gx, gy, gw, gh, c| {
          let a = c.a() as f32 / 255. * alpha;
          if a <= 0. {
            return;
          }
          let x0 = (ox + dx).round() as i32 + gx;
          let y0 = oy.round() as i32 + gy;
          for yy in y0.max(0)..(y0 + gh as i32).min(h) {
            for xx in x0.max(0)..(x0 + gw as i32).min(w) {
              let i = ((yy * w + xx) * 4) as usize;
              for ch in 0..3 {
                let dst = data[i + ch] as f32;
                data[i + ch] = (color[ch] as f32 * a + dst * (1. - a)).round() as u8;
              }
              data[i + 3] = 255;
            }
          }
        },
      );
    }
    line_w / s
  }
}

struct DrawCtx<'a> {
  layout: &'a Layout,
  ex: &'a ExportOptions,
  font: &'a str,
  other_font: &'a str,
  mono: &'a str,
}

impl DrawCtx<'_> {
  fn palette(&self, tone: ToneId) -> Palette {
    match self.ex.theme {
      ChartTheme::Color => colors(tone),
      ChartTheme::Mono => MONO,
    }
  }
}

fn draw_label(c: &mut Canvas, d: &DrawCtx, t: &PlacedText, x: f32, y: f32) {
  let accent = d.palette(t.tone).accent;
  match t.kind {
    TextKind::Section => {
      c.circle(x + 3.5, y + 8.5, 3.5, accent);
      let w = c.text(
        &Text::new(t.text, UI_FONT, 12.5).bold(),
        x + 11.,
        y + 13.,
        Align::Left,
      );
      if let Some(hint) = t.hint {
        c.text(
          &Text::new(hint, UI_FONT, 8.5).color(MUTED),
          x + 11. + w + 6.,
          y + 13.,
          Align::Left,
        );
      }
    }
    TextKind::Group => {
      c.round_rect((x, y + 1.5, 2., 8.), 1., Some(accent), None);
      let w = c.text(
        &Text::new(t.text, UI_FONT, 8.5).bold(),
        x + 5.,
        y + 9.,
        Align::Left,
      );
      // the hint stays over its own group: smaller when it is a little too long, else left out
      if let Some(hint) = t.hint {
        let size = c.fit(Text::new(hint, UI_FONT, 7.), t.w - (5. + w + 4.));
        if size >= MIN_HINT_SIZE {
          c.text(
            &Text::new(hint, UI_FONT, size).color(MUTED),
            x + 5. + w + 4.,
            y + 9.,
            Align::Left,
          );
        }
      }
    }
    TextKind::Varga => {
      let mid = y + t.h / 2.;
      c.round_rect((x, mid - 9., 2., 18.), 1., Some(accent), None);
      let size = c.fit(Text::new(t.text, UI_FONT, 8.).bold(), 40.);
      c.text(
        &Text::new(t.text, UI_FONT, size).bold(),
        x + 5.,
        mid - 1.,
        Align::Left,
      );
      if let Some(hint) = t.hint {
        let size = c.fit(Text::new(hint, UI_FONT, 6.5), 40.);
        c.text(
          &Text::new(hint, UI_FONT, size).color(MUTED),
          x + 5.,
          mid + 7.5,
          Align::Left,
        );
      }
    }
  }
}

/// One line of small text, dropping the items which do not fit
fn fit_list(c: &mut Canvas, items: &[String], family: &str, size: f32, max_width: f32) -> String {
  let mut shown: Vec<&str> = vec![];
  for (i, item) in items.iter().enumerate() {
    let mut next = shown.clone();
    next.push(item);
    // room for the " …" too while more items are left
    let more = if i + 1 < items.len() { " …" } else { "" };
    if c.measure(&Text::new(
      &format!("{}{more}", next.join("  ")),
      family,
      size,
    )) > max_width
    {
      break;
    }
    shown = next;
  }
  if shown.is_empty() {
    return items.first().cloned().unwrap_or_default();
  }
  if shown.len() < items.len() {
    format!("{} …", shown.join("  "))
  } else {
    shown.join("  ")
  }
}

fn draw_cell(c: &mut Canvas, d: &DrawCtx, p: &PlacedCell, x: f32, y: f32) {
  let Some(cell) = &p.cell else {
    c.round_rect(
      (x + 0.3, y + 0.3, p.w - 0.6, p.h - 0.6),
      4.,
      None,
      Some((LINE, 0.6, true)),
    );
    return;
  };
  let palette = d.palette(p.tone);
  let rows = cell_rows(d.ex.chart.mode);
  let inner = p.w - 6.;
  let cx = x + p.w / 2.;
  c.round_rect(
    (x + 0.375, y + 0.375, p.w - 0.75, p.h - 0.75),
    4.,
    Some(palette.fill),
    Some((palette.border, 0.75, false)),
  );

  // the letter, with its mAtrA sign
  let mut row_y = y + rows.pad;
  let glyph_base = row_y + rows.glyph * 0.72;
  if is_invisible(&cell.main.text) {
    let label = cell.label.unwrap_or("?");
    let size = c.fit(Text::new(label, UI_FONT, 7.).bold(), inner);
    c.text(
      &Text::new(label, UI_FONT, size).bold().color(MUTED),
      cx,
      row_y + rows.glyph / 2. + 2.5,
      Align::Center,
    );
  } else {
    let main = display_text(&cell.main.text);
    let sign = cell.sign.as_ref().map(|s| display_text(&s.text));
    let gap = if sign.is_some() { 4. } else { 0. };
    let w_main = c.measure(&Text::new(&main, d.font, 19.));
    let w_sign = sign
      .as_deref()
      .map_or(0., |s| c.measure(&Text::new(s, d.font, 19.)));
    let total = w_main + gap + w_sign;
    let k = if total > inner { inner / total } else { 1. };
    let left = cx - total * k / 2.;
    c.text(
      &Text::new(&main, d.font, 19. * k).color(palette.glyph),
      left,
      glyph_base,
      Align::Left,
    );
    if let Some(sign) = &sign {
      c.text(
        &Text::new(sign, d.font, 19. * k)
          .color(palette.glyph)
          .alpha(0.7),
        left + (w_main + gap) * k,
        glyph_base,
        Align::Left,
      );
    }
  }
  row_y += rows.glyph;

  // the key, or the letter of the compared script
  let (alternates, alt_font, alt_size): (&[String], &str, f32) = match d.ex.chart.mode {
    ChartMode::Typing => {
      let key = cell.main.primary.as_deref().unwrap_or("");
      let size = c.fit(Text::new(key, d.mono, 8.5).bold(), inner - 6.);
      let kw = (c.measure(&Text::new(key, d.mono, size)) + 7.).min(inner);
      let kh = 11.5;
      c.round_rect(
        (cx - kw / 2., row_y, kw, kh),
        2.,
        Some(KEY_FILL),
        Some((KEY_BORDER, 0.6, false)),
      );
      // the thicker lower edge of a key
      c.line(
        (cx - kw / 2. + 1.5, row_y + kh),
        (cx + kw / 2. - 1.5, row_y + kh),
        KEY_BORDER,
        1.2,
      );
      c.text(
        &Text::new(key, d.mono, size).bold().color(INK),
        cx,
        row_y + kh / 2. + size * 0.36,
        Align::Center,
      );
      (&cell.main.alternates, d.mono, 6.8)
    }
    ChartMode::Compare => {
      c.line((cx - 9., row_y), (cx + 9., row_y), LINE, 0.6);
      let other = cell.other.as_ref();
      let text = other
        .map(|o| o.text.as_str())
        .filter(|t| !t.is_empty())
        .map_or_else(|| "—".to_string(), display_text);
      let full = match other.and_then(|o| o.sign.as_deref()) {
        Some(sign) => format!("{text} {}", display_text(sign)),
        None => text,
      };
      let color = if other.is_some_and(|o| !o.text.is_empty()) {
        SOFT_INK
      } else {
        MUTED
      };
      let size = c.fit(Text::new(&full, d.other_font, 15.), inner);
      c.text(
        &Text::new(&full, d.other_font, size).color(color),
        cx,
        row_y + rows.second * 0.72,
        Align::Center,
      );
      (
        other.map_or(&[][..], |o| &o.alternates[..]),
        d.other_font,
        7.5,
      )
    }
  };
  row_y += rows.second;

  if p.alternates_row && d.ex.chart.alternates && !alternates.is_empty() {
    let line = fit_list(c, alternates, alt_font, alt_size, inner);
    c.text(
      &Text::new(&line, alt_font, alt_size).color(MUTED),
      cx,
      row_y + 7.5,
      Align::Center,
    );
  }
}

fn draw_page(c: &mut Canvas, d: &DrawCtx, page: &Page, index: usize, count: usize, height: f32) {
  let width = d.ex.chart.paper.size().0;
  (c.tx, c.ty, c.k) = (0., 0., 1.);
  c.fill_rect(0., 0., width, height, WHITE);

  // header
  let right = width - MARGIN;
  let script = d.layout.script.as_ref();
  let title = match d.layout.compare {
    Some(compare) => format!("{script}  –  {}", compare.as_ref()),
    None => script.to_string(),
  };
  let size = c.fit(
    Text::new(&title, UI_FONT, 19.).bold(),
    width - 2. * MARGIN - 110.,
  );
  c.text(
    &Text::new(&title, UI_FONT, size).bold(),
    MARGIN,
    MARGIN + 17.,
    Align::Left,
  );
  let mut subtitle = match d.layout.compare {
    Some(compare) => format!(
      "Each letter of {script} with the same letter in {} below it",
      compare.as_ref()
    ),
    None => "Typing chart: type the key shown under a letter to get it".to_string(),
  };
  if index > 0 {
    subtitle.push_str(" (continued)");
  }
  c.text(
    &Text::new(&subtitle, UI_FONT, 8.5).color(MUTED),
    MARGIN,
    MARGIN + 31.,
    Align::Left,
  );
  c.text(
    &Text::new("Lipi Lekhika", UI_FONT, 10.).bold(),
    right,
    MARGIN + 13.,
    Align::Right,
  );
  c.text(
    &Text::new("lipilekhika.in", UI_FONT, 7.5).color(MUTED),
    right,
    MARGIN + 24.,
    Align::Right,
  );
  c.line(
    (MARGIN, MARGIN + HEADER_HEIGHT - 12.),
    (right, MARGIN + HEADER_HEIGHT - 12.),
    LINE,
    0.6,
  );

  // a chart made smaller to fit on the page stays in the middle
  let content_width = width - 2. * MARGIN;
  (c.tx, c.ty, c.k) = (
    MARGIN + content_width * (1. - page.scale) / 2.,
    CONTENT_TOP,
    page.scale,
  );
  for (y, block) in &page.blocks {
    for t in &block.texts {
      draw_label(c, d, t, t.x, y + t.y);
    }
    for cell in &block.cells {
      draw_cell(c, d, cell, cell.x, y + cell.y);
    }
  }
  (c.tx, c.ty, c.k) = (0., 0., 1.);

  // footer
  let footer_y = height - MARGIN - FOOTER_HEIGHT + 12.;
  if d.ex.chart.mode == ChartMode::Typing {
    let note = if d.ex.chart.alternates {
      "Keys are case sensitive. The smaller keys under a letter type it too."
    } else {
      "Keys are case sensitive."
    };
    c.text(
      &Text::new(note, UI_FONT, 7.).color(MUTED),
      MARGIN,
      footer_y,
      Align::Left,
    );
  }
  if count > 1 {
    c.text(
      &Text::new(&format!("{} / {count}", index + 1), UI_FONT, 7.).color(MUTED),
      right,
      footer_y,
      Align::Right,
    );
  }
}

/// The largest image drawn, in pixels
const MAX_PIXELS: f32 = 40_000_000.;

fn draw(
  engine: &mut Engine,
  d: &DrawCtx,
  page: &Page,
  index: usize,
  count: usize,
  height: f32,
  scale: f32,
) -> Pixmap {
  let width = d.ex.chart.paper.size().0;
  let scale = scale.min((MAX_PIXELS / (width * height)).sqrt());
  let pix = Pixmap::new(
    (width * scale).round() as u32,
    (height * scale).round() as u32,
  )
  .expect("a chart page has a size");
  let mut canvas = Canvas {
    pix,
    scale,
    tx: 0.,
    ty: 0.,
    k: 1.,
    engine,
  };
  draw_page(&mut canvas, d, page, index, count, height);
  canvas.pix
}

fn encode_png(pix: &Pixmap) -> Result<Vec<u8>, String> {
  let image = image::RgbaImage::from_raw(pix.width(), pix.height(), pix.data().to_vec())
    .ok_or("the image has no pixels")?;
  let mut out = std::io::Cursor::new(Vec::new());
  image
    .write_to(&mut out, image::ImageFormat::Png)
    .map_err(|e| e.to_string())?;
  Ok(out.into_inner())
}

/// The image is all of the chart on one page, as long as it needs to be
fn image_height(page: &Page, ex: &ExportOptions) -> f32 {
  content_height(page).max(ex.chart.paper.size().0 * 0.5)
}

/// Draws the pages: the image (one page), or each page of the PDF
fn pages(layout: &Layout, ex: &ExportOptions, scale: f32) -> Vec<Pixmap> {
  let layout = select_groups(layout, &ex.parts);
  let blocks = chart_blocks(&layout, &ex.chart);
  let font = script_font_family(layout.script).unwrap_or(UI_FONT);
  let other_font = layout
    .compare
    .and_then(script_font_family)
    .unwrap_or(UI_FONT);
  let mut engine = ENGINE.lock().unwrap_or_else(|e| e.into_inner());
  let mono = engine.mono.clone();
  let d = DrawCtx {
    layout: &layout,
    ex,
    font,
    other_font,
    mono: &mono,
  };
  match ex.format {
    ChartFormat::Png => {
      let page = paginate(&blocks, None).remove(0);
      let height = image_height(&page, ex);
      vec![draw(&mut engine, &d, &page, 0, 1, height, scale)]
    }
    ChartFormat::Pdf => {
      let height = ex.chart.paper.size().1;
      let pages = paginate(&blocks, Some(height));
      let count = pages.len();
      pages
        .iter()
        .enumerate()
        .map(|(i, page)| draw(&mut engine, &d, page, i, count, height, scale))
        .collect()
    }
  }
}

/// The chart as the file to save: a PNG, or a PDF
pub fn render_chart(layout: &Layout, ex: &ExportOptions) -> Result<Vec<u8>, String> {
  match ex.format {
    ChartFormat::Png => encode_png(&pages(layout, ex, 3.)[0]),
    ChartFormat::Pdf => {
      let (width, height) = ex.chart.paper.size();
      let pdf_pages: Vec<PdfPage> = pages(layout, ex, 4.)
        .iter()
        .map(|pix| PdfPage {
          width,
          height,
          image: compress_rgb(pix.data(), pix.width(), pix.height()),
        })
        .collect();
      let script = layout.script.as_ref();
      let title = match layout.compare {
        Some(compare) => format!("{script} - {} chart", compare.as_ref()),
        None => format!("{script} typing chart"),
      };
      Ok(build_pdf(
        &pdf_pages,
        &title,
        "Lipi Lekhika (lipilekhika.in)",
      ))
    }
  }
}

/// The chart as it will be saved, for the preview: the image or each page of the PDF, as PNGs
/// at `scale` pixels per point (the size it is shown at, so it stays sharp on a HiDPI screen)
pub fn render_preview(
  layout: &Layout,
  ex: &ExportOptions,
  scale: f32,
) -> Result<Vec<(Vec<u8>, u32, u32)>, String> {
  pages(layout, ex, scale.clamp(1., 4.))
    .iter()
    .map(|pix| Ok((encode_png(pix)?, pix.width(), pix.height())))
    .collect()
}

#[cfg(test)]
mod tests {
  use super::super::{ChartOptions, PaperSize, default_parts};
  use super::*;
  use crate::ui::typing_help::layout::build_layout;
  use lipilekhika::ScriptListEnum;

  #[test]
  fn draws_a_png_and_a_pdf() {
    let layout = build_layout(ScriptListEnum::Tamil, None);
    let mut ex = ExportOptions {
      chart: ChartOptions {
        mode: ChartMode::Typing,
        alternates: true,
        paper: PaperSize::A4,
      },
      format: ChartFormat::Png,
      theme: ChartTheme::Color,
      parts: default_parts(),
    };
    let png = render_chart(&layout, &ex).unwrap();
    assert!(png.starts_with(b"\x89PNG"));
    ex.format = ChartFormat::Pdf;
    let pdf = render_chart(&layout, &ex).unwrap();
    assert!(pdf.starts_with(b"%PDF-1.4"));
    // `CHART_OUT=<dir>` keeps the files, to look at them
    if let Ok(dir) = std::env::var("CHART_OUT") {
      std::fs::write(format!("{dir}/tamil.png"), &png).unwrap();
      std::fs::write(format!("{dir}/tamil.pdf"), &pdf).unwrap();
      ex.format = ChartFormat::Png;
      let devanagari = build_layout(ScriptListEnum::Devanagari, None);
      std::fs::write(
        format!("{dir}/devanagari.png"),
        render_chart(&devanagari, &ex).unwrap(),
      )
      .unwrap();
    }
  }
}
