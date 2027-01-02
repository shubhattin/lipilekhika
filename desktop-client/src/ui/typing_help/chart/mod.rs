//! The downloadable chart of the typing help, a port of the web app's
//! `docs/docs-and-web-client/src/components/typing_help/chart/chart_layout.ts`: a compact,
//! printable sheet of the letters (with their keys, or their counterparts in the compared
//! script), saved as a PNG or a PDF.
//!
//! This file is the pure part: which groups go in, where each card sits and how the blocks are
//! split into pages. Every length is in PDF points (1/72 inch). Drawing is in `draw.rs`, the PDF
//! file in `pdf.rs`.

pub mod draw;
pub mod pdf;

use super::layout::{Cell, Group, Layout, SectionId};
use lipilekhika::ScriptListEnum;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChartFormat {
  Png,
  Pdf,
}

impl ChartFormat {
  pub fn extension(self) -> &'static str {
    match self {
      Self::Png => "png",
      Self::Pdf => "pdf",
    }
  }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChartTheme {
  Color,
  Mono,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PaperSize {
  A4,
  Letter,
}

impl PaperSize {
  /// width and height in points
  pub fn size(self) -> (f32, f32) {
    match self {
      Self::A4 => (595.28, 841.89),
      Self::Letter => (612., 792.),
    }
  }

  pub fn label(self) -> &'static str {
    match self {
      Self::A4 => "A4",
      Self::Letter => "Letter",
    }
  }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChartMode {
  Typing,
  Compare,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ToneId {
  Sky,
  Rose,
  Emerald,
  Violet,
  Amber,
  Fuchsia,
}

/// each group is coloured by what it holds, the same colours as the typing help
pub fn tone_id_of(section: SectionId, group: &str) -> ToneId {
  match section {
    SectionId::Svara => ToneId::Sky,
    SectionId::Vyanjana if group == "conjuncts" => ToneId::Emerald,
    SectionId::Vyanjana => ToneId::Rose,
    SectionId::Other if group == "numerals" => ToneId::Violet,
    SectionId::Other => ToneId::Amber,
    SectionId::Special if group == "signs" => ToneId::Sky,
    SectionId::Special => ToneId::Fuchsia,
  }
}

/// What can be put in the chart, a few groups of the layout make one choice (the vargas)
#[derive(Debug)]
pub struct ChartPart {
  pub id: &'static str,
  pub label: &'static str,
  pub groups: &'static [(SectionId, &'static str)],
  /// in the default chart: the letters a learner needs, which fit on one page
  pub default: bool,
}

use SectionId::{Other, Special, Svara, Vyanjana};

pub const CHART_PARTS: &[ChartPart] = &[
  ChartPart {
    id: "svara",
    label: "Svara (vowels)",
    groups: &[(Svara, "svara")],
    default: true,
  },
  ChartPart {
    id: "vargas",
    label: "Vargas (ka to ma)",
    groups: &[
      (Vyanjana, "ka"),
      (Vyanjana, "cha"),
      (Vyanjana, "Ta"),
      (Vyanjana, "ta"),
      (Vyanjana, "pa"),
    ],
    default: true,
  },
  ChartPart {
    id: "antahstha-ushma",
    label: "Semivowels and sibilants",
    groups: &[(Vyanjana, "antahstha"), (Vyanjana, "ushma")],
    default: true,
  },
  // ळ, and the letters of the southern scripts (ழ ற ன)
  ChartPart {
    id: "additional",
    label: "Additional consonants",
    groups: &[(Vyanjana, "extra")],
    default: true,
  },
  ChartPart {
    id: "conjuncts",
    label: "Common conjuncts",
    groups: &[(Vyanjana, "conjuncts")],
    default: true,
  },
  ChartPart {
    id: "yogavaha",
    label: "Ayogavāha",
    groups: &[(Other, "yogavaha")],
    default: true,
  },
  ChartPart {
    id: "numerals",
    label: "Numerals",
    groups: &[(Other, "numerals")],
    default: true,
  },
  ChartPart {
    id: "nukta",
    label: "Nukta forms",
    groups: &[(Vyanjana, "nukta")],
    default: false,
  },
  ChartPart {
    id: "symbols",
    label: "Symbols",
    groups: &[(Other, "symbols")],
    default: false,
  },
  ChartPart {
    id: "punctuation",
    label: "Punctuation",
    groups: &[(Other, "punctuation")],
    default: false,
  },
  ChartPart {
    id: "vedic",
    label: "Vedic accents",
    groups: &[(Other, "vedic")],
    default: false,
  },
  ChartPart {
    id: "signs",
    label: "Standalone mātrā signs",
    groups: &[(Special, "signs")],
    default: false,
  },
  ChartPart {
    id: "extra",
    label: "Extra characters",
    groups: &[(Special, "extra")],
    default: false,
  },
  ChartPart {
    id: "unlisted",
    label: "Other characters",
    groups: &[(Special, "unlisted")],
    default: false,
  },
];

fn has_group(layout: &Layout, section: SectionId, group: &str) -> bool {
  layout
    .sections
    .iter()
    .any(|s| s.id == section && s.groups.iter().any(|g| g.id == group))
}

/// The parts this layout has something for
pub fn available_parts(layout: &Layout) -> Vec<&'static ChartPart> {
  CHART_PARTS
    .iter()
    .filter(|p| p.groups.iter().any(|(s, g)| has_group(layout, *s, g)))
    .collect()
}

pub fn default_parts() -> Vec<&'static str> {
  CHART_PARTS
    .iter()
    .filter(|p| p.default)
    .map(|p| p.id)
    .collect()
}

/// The layout with only the groups of the chosen parts
pub fn select_groups(layout: &Layout, parts: &[&str]) -> Layout {
  let keep = |section: SectionId, group: &str| {
    CHART_PARTS
      .iter()
      .filter(|p| parts.contains(&p.id))
      .any(|p| p.groups.iter().any(|(s, g)| *s == section && *g == group))
  };
  let mut out = layout.clone();
  out.controls = None;
  for section in &mut out.sections {
    let id = section.id;
    section.groups.retain(|g| keep(id, g.id));
    for group in &mut section.groups {
      // the hint of the numerals is about a setting of the app
      if group.id == "numerals" {
        group.hint = None;
      }
    }
  }
  out.sections.retain(|s| !s.groups.is_empty());
  out
}

fn slug(text: &str) -> String {
  let mut out = String::new();
  for c in text.to_lowercase().chars() {
    if c.is_ascii_alphanumeric() {
      out.push(c);
    } else if !out.is_empty() && !out.ends_with('-') {
      out.push('-');
    }
  }
  out.trim_end_matches('-').to_string()
}

/// `devanagari-typing-chart.pdf`, `devanagari-vs-romanized.png`
pub fn chart_file_name(
  script: ScriptListEnum,
  compare: Option<ScriptListEnum>,
  format: ChartFormat,
) -> String {
  let name = match compare {
    Some(compare) => format!("{}-vs-{}", slug(script.as_ref()), slug(compare.as_ref())),
    None => format!("{}-typing-chart", slug(script.as_ref())),
  };
  format!("{name}.{}", format.extension())
}

// ---------------------------------------------------------------- geometry

pub const MARGIN: f32 = 30.;
pub const HEADER_HEIGHT: f32 = 50.;
pub const FOOTER_HEIGHT: f32 = 18.;
pub const CONTENT_TOP: f32 = MARGIN + HEADER_HEIGHT;
/// width of the varga names before their rows
const VARGA_LABEL: f32 = 46.;
/// space between two groups side by side
const GROUP_GAP: f32 = 14.;
/// space between two cards
pub const CELL_GAP: f32 = 4.;
const SECTION_TITLE: f32 = 20.;
const GROUP_TITLE: f32 = 13.;
const BLOCK_GAP: f32 = 8.;
const SECTION_GAP: f32 = 10.;
/// the letters of the right panel beside the vargas
const PANEL_COLS: usize = 4;
/// the smallest a chart is made to keep it on one page, below it the chart is split
pub const MIN_FIT_SCALE: f32 = 0.8;

/// The rows of a card: the letter, then its key (or the compared letter), then the alternates
#[derive(Debug, Clone, Copy)]
pub struct CellSize {
  pub glyph: f32,
  pub second: f32,
  pub alternates: f32,
  pub pad: f32,
}

pub fn cell_rows(mode: ChartMode) -> CellSize {
  match mode {
    ChartMode::Typing => CellSize {
      glyph: 27.,
      second: 13.,
      alternates: 9.,
      pad: 4.,
    },
    ChartMode::Compare => CellSize {
      glyph: 27.,
      second: 21.,
      alternates: 9.,
      pad: 4.,
    },
  }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ChartOptions {
  pub mode: ChartMode,
  pub alternates: bool,
  pub paper: PaperSize,
}

#[derive(Debug, Clone)]
pub struct PlacedCell {
  pub x: f32,
  pub y: f32,
  pub w: f32,
  pub h: f32,
  pub cell: Option<Cell>,
  pub tone: ToneId,
  /// the card has a line for the alternates
  pub alternates_row: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TextKind {
  Section,
  Group,
  Varga,
}

#[derive(Debug, Clone)]
pub struct PlacedText {
  pub x: f32,
  pub y: f32,
  pub kind: TextKind,
  pub text: &'static str,
  pub hint: Option<&'static str>,
  pub tone: ToneId,
  /// the varga name is centered on its row
  pub h: f32,
  /// the width of the group under a group title, its hint stays in it
  pub w: f32,
}

/// A piece of the chart which is never split between pages
#[derive(Debug, Clone, Default)]
pub struct Block {
  pub height: f32,
  pub cells: Vec<PlacedCell>,
  pub texts: Vec<PlacedText>,
  pub gap_before: f32,
}

fn has_alternates(cells: &[Option<Cell>], opts: &ChartOptions) -> bool {
  opts.alternates
    && cells.iter().flatten().any(|c| match opts.mode {
      ChartMode::Typing => !c.main.alternates.is_empty(),
      ChartMode::Compare => c.other.as_ref().is_some_and(|o| !o.alternates.is_empty()),
    })
}

fn cell_height(opts: &ChartOptions, alternates_row: bool) -> f32 {
  let s = cell_rows(opts.mode);
  s.pad * 2. + s.glyph + s.second + if alternates_row { s.alternates } else { 0. }
}

/// The width of a card, so that the vargas, a gap and the right panel fill the page
pub fn cell_pitch(paper: PaperSize) -> f32 {
  (paper.size().0 - 2. * MARGIN - VARGA_LABEL - GROUP_GAP + CELL_GAP) / (5 + PANEL_COLS) as f32
}

/// The cards of a group in rows, as even as they can be (18 svaras: 2 rows of 9)
fn grid_cols(group: &Group, max: usize) -> usize {
  if let Some(columns) = group.columns {
    return columns;
  }
  let n = group.cells.len().max(1);
  let rows = n.div_ceil(max);
  n.div_ceil(rows)
}

struct GroupBox<'a> {
  width: f32,
  height: f32,
  group: &'a Group,
  cols: usize,
  cell_h: f32,
  title_h: f32,
  tone: ToneId,
  alternates_row: bool,
  pitch: f32,
}

impl GroupBox<'_> {
  fn new<'a>(
    section: SectionId,
    group: &'a Group,
    max_cols: usize,
    with_title: bool,
    opts: &ChartOptions,
  ) -> GroupBox<'a> {
    let pitch = cell_pitch(opts.paper);
    let cols = grid_cols(group, max_cols);
    let rows = group.cells.len().div_ceil(cols);
    let alternates_row = has_alternates(&group.cells, opts);
    let cell_h = cell_height(opts, alternates_row);
    let title_h = if with_title { GROUP_TITLE } else { 0. };
    GroupBox {
      width: cols as f32 * pitch - CELL_GAP,
      height: title_h + rows as f32 * (cell_h + CELL_GAP) - CELL_GAP,
      group,
      cols,
      cell_h,
      title_h,
      tone: tone_id_of(section, group.id),
      alternates_row,
      pitch,
    }
  }

  fn place(&self, x: f32, y: f32, block: &mut Block) {
    if self.title_h > 0. {
      block.texts.push(PlacedText {
        x,
        y,
        kind: TextKind::Group,
        text: self.group.title,
        hint: self.group.hint,
        tone: self.tone,
        h: 0.,
        w: self.width,
      });
    }
    for (i, cell) in self.group.cells.iter().enumerate() {
      block.cells.push(PlacedCell {
        x: x + (i % self.cols) as f32 * self.pitch,
        y: y + self.title_h + (i / self.cols) as f32 * (self.cell_h + CELL_GAP),
        w: self.pitch - CELL_GAP,
        h: self.cell_h,
        cell: cell.clone(),
        tone: self.tone,
        alternates_row: self.alternates_row,
      });
    }
  }
}

/// Groups side by side while they fit in the width, one block per line
fn flow_blocks(
  section: SectionId,
  section_title: &str,
  groups: &[&Group],
  opts: &ChartOptions,
) -> Vec<Block> {
  let width = opts.paper.size().0 - 2. * MARGIN;
  let max_cols = (((width + CELL_GAP) / cell_pitch(opts.paper)).floor() as usize).max(1);
  let mut lines: Vec<Vec<GroupBox>> = vec![];
  let mut line: Vec<GroupBox> = vec![];
  let mut x = 0.;
  for group in groups {
    let gbox = GroupBox::new(section, group, max_cols, group.title != section_title, opts);
    if !line.is_empty() && x + gbox.width > width {
      lines.push(std::mem::take(&mut line));
      x = 0.;
    }
    x += gbox.width + GROUP_GAP;
    line.push(gbox);
  }
  if !line.is_empty() {
    lines.push(line);
  }
  lines
    .into_iter()
    .map(|items| {
      let mut block = Block {
        gap_before: BLOCK_GAP,
        ..Default::default()
      };
      let mut x = 0.;
      for gbox in &items {
        gbox.place(x, 0., &mut block);
        x += gbox.width + GROUP_GAP;
        block.height = block.height.max(gbox.height);
      }
      block
    })
    .collect()
}

/// The vargas as a square with their names before the rows, the other consonants beside it
fn vyanjana_blocks(title: &str, groups: &[&Group], opts: &ChartOptions) -> Vec<Block> {
  let vargas: Vec<&Group> = groups
    .iter()
    .copied()
    .filter(|g| g.columns.is_some())
    .collect();
  let rest: Vec<&Group> = groups
    .iter()
    .copied()
    .filter(|g| g.columns.is_none())
    .collect();
  if vargas.is_empty() {
    return flow_blocks(Vyanjana, title, &rest, opts);
  }
  let pitch = cell_pitch(opts.paper);
  let mut block = Block {
    gap_before: BLOCK_GAP,
    ..Default::default()
  };
  let mut y = 0.;
  for group in &vargas {
    let gbox = GroupBox::new(Vyanjana, group, 5, false, opts);
    gbox.place(VARGA_LABEL, y, &mut block);
    block.texts.push(PlacedText {
      x: 0.,
      y,
      kind: TextKind::Varga,
      text: group.title,
      hint: group.hint,
      tone: ToneId::Rose,
      h: gbox.height,
      w: f32::INFINITY,
    });
    y += gbox.height + CELL_GAP;
  }
  let left_height = y - CELL_GAP;

  // the other consonants beside the vargas, a little longer than them at most
  let panel_x = VARGA_LABEL + 5. * pitch - CELL_GAP + GROUP_GAP;
  let mut py = 0.;
  for group in &rest {
    let gbox = GroupBox::new(Vyanjana, group, PANEL_COLS, true, opts);
    gbox.place(panel_x, py, &mut block);
    py += gbox.height + BLOCK_GAP;
  }
  block.height = left_height.max(py - BLOCK_GAP);
  vec![block]
}

fn shift(block: &mut Block, dy: f32) {
  block.height += dy;
  for c in &mut block.cells {
    c.y += dy;
  }
  for t in &mut block.texts {
    t.y += dy;
  }
}

/// The blocks of the chart from top to bottom, x from the left margin, y from the block top
pub fn chart_blocks(layout: &Layout, opts: &ChartOptions) -> Vec<Block> {
  let mut blocks: Vec<Block> = vec![];
  for section in &layout.sections {
    let groups: Vec<&Group> = section.groups.iter().collect();
    let mut section_blocks = if section.id == Vyanjana {
      vyanjana_blocks(section.title, &groups, opts)
    } else {
      flow_blocks(section.id, section.title, &groups, opts)
    };
    if section_blocks.is_empty() {
      continue;
    }
    // the title of the section stays with its first line
    let first = &mut section_blocks[0];
    shift(first, SECTION_TITLE);
    first.texts.insert(
      0,
      PlacedText {
        x: 0.,
        y: 0.,
        kind: TextKind::Section,
        text: section.title,
        hint: section.hint,
        tone: tone_id_of(section.id, section.groups.first().map_or("", |g| g.id)),
        h: 0.,
        w: f32::INFINITY,
      },
    );
    first.gap_before = if blocks.is_empty() { 0. } else { SECTION_GAP };
    blocks.extend(section_blocks);
  }
  blocks
}

/// A page of blocks, `y` from the top of the content (below the header). The content is drawn
/// at `scale`, a chart a little too long for a page is made smaller to fit on it.
#[derive(Debug, Clone)]
pub struct Page {
  pub scale: f32,
  pub blocks: Vec<(f32, Block)>,
}

fn stack(blocks: &[Block]) -> Vec<(f32, Block)> {
  let mut y = 0.;
  blocks
    .iter()
    .enumerate()
    .map(|(i, block)| {
      let start = if i == 0 { 0. } else { y + block.gap_before };
      y = start + block.height;
      (start, block.clone())
    })
    .collect()
}

fn stacked_height(stacked: &[(f32, Block)]) -> f32 {
  stacked.last().map_or(0., |(y, b)| y + b.height)
}

/// The blocks on pages of `page_height`, or all on one page when there is no height
pub fn paginate(blocks: &[Block], page_height: Option<f32>) -> Vec<Page> {
  let all = stack(blocks);
  let Some(page_height) = page_height else {
    return vec![Page {
      scale: 1.,
      blocks: all,
    }];
  };
  let room = page_height - CONTENT_TOP - FOOTER_HEIGHT - MARGIN;
  let total = stacked_height(&all);
  if total <= room {
    return vec![Page {
      scale: 1.,
      blocks: all,
    }];
  }
  if total * MIN_FIT_SCALE <= room {
    return vec![Page {
      scale: room / total,
      blocks: all,
    }];
  }
  let mut pages = vec![];
  let mut page: Vec<Block> = vec![];
  let mut y = 0.;
  for block in blocks {
    let start = if page.is_empty() {
      0.
    } else {
      y + block.gap_before
    };
    if !page.is_empty() && start + block.height > room {
      pages.push(Page {
        scale: 1.,
        blocks: stack(&page),
      });
      page = vec![block.clone()];
      y = block.height;
      continue;
    }
    page.push(block.clone());
    y = start + block.height;
  }
  if !page.is_empty() {
    pages.push(Page {
      scale: 1.,
      blocks: stack(&page),
    });
  }
  pages
}

/// The height of a page which has all of its blocks (the image)
pub fn content_height(page: &Page) -> f32 {
  CONTENT_TOP + stacked_height(&page.blocks) * page.scale + FOOTER_HEIGHT + MARGIN
}

/// The number of pages the PDF would have, for the hint in the download menu
pub fn pdf_page_count(layout: &Layout, opts: &ChartOptions, parts: &[&str]) -> usize {
  let blocks = chart_blocks(&select_groups(layout, parts), opts);
  paginate(&blocks, Some(opts.paper.size().1)).len()
}

#[cfg(test)]
mod tests {
  use super::super::layout::build_layout;
  use super::*;

  const SCRIPTS: &[ScriptListEnum] = &[
    ScriptListEnum::Devanagari,
    ScriptListEnum::Tamil,
    ScriptListEnum::Malayalam,
    ScriptListEnum::Telugu,
    ScriptListEnum::Bengali,
    ScriptListEnum::Romanized,
    ScriptListEnum::Itrans,
    ScriptListEnum::Brahmi,
  ];

  fn options() -> Vec<ChartOptions> {
    let mut out = vec![];
    for mode in [ChartMode::Typing, ChartMode::Compare] {
      for paper in [PaperSize::A4, PaperSize::Letter] {
        out.push(ChartOptions {
          mode,
          paper,
          alternates: true,
        });
      }
    }
    out
  }

  fn layout_for(script: ScriptListEnum, mode: ChartMode) -> Layout {
    let compare = match (mode, script) {
      (ChartMode::Typing, _) => None,
      (_, ScriptListEnum::Romanized) => Some(ScriptListEnum::Devanagari),
      _ => Some(ScriptListEnum::Romanized),
    };
    build_layout(script, compare)
  }

  #[test]
  fn the_default_chart_fits_on_one_page() {
    for &script in SCRIPTS {
      for opts in options() {
        let layout = layout_for(script, opts.mode);
        assert_eq!(
          pdf_page_count(&layout, &opts, &default_parts()),
          1,
          "{script:?} {opts:?}"
        );
      }
    }
  }

  #[test]
  fn every_card_stays_inside_the_page() {
    let all: Vec<&str> = CHART_PARTS.iter().map(|p| p.id).collect();
    for &script in SCRIPTS {
      for opts in options() {
        let layout = layout_for(script, opts.mode);
        let (width, height) = opts.paper.size();
        let blocks = chart_blocks(&select_groups(&layout, &all), &opts);
        for page in paginate(&blocks, Some(height)) {
          assert!(page.scale >= MIN_FIT_SCALE);
          for (y, block) in &page.blocks {
            assert!(
              CONTENT_TOP + (y + block.height) * page.scale
                <= height - MARGIN - FOOTER_HEIGHT + 0.01
            );
            for c in &block.cells {
              assert!(c.x >= 0.);
              assert!(MARGIN + c.x + c.w <= width - MARGIN + 0.01, "{script:?}");
            }
          }
        }
      }
    }
  }

  #[test]
  fn cards_do_not_overlap() {
    let layout = build_layout(ScriptListEnum::Devanagari, None);
    let opts = ChartOptions {
      mode: ChartMode::Typing,
      paper: PaperSize::A4,
      alternates: true,
    };
    let selected = select_groups(&layout, &["vargas", "antahstha-ushma", "nukta"]);
    let blocks = chart_blocks(&selected, &opts);
    let cells = &blocks[0].cells;
    for (i, a) in cells.iter().enumerate() {
      for b in &cells[i + 1..] {
        let overlap = a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
        assert!(!overlap);
      }
    }
  }

  #[test]
  fn the_parts_follow_the_script() {
    let ids = |script, compare| {
      available_parts(&build_layout(script, compare))
        .iter()
        .map(|p| p.id)
        .collect::<Vec<_>>()
    };
    assert!(ids(ScriptListEnum::Tamil, None).contains(&"additional"));
    assert!(ids(ScriptListEnum::Devanagari, None).contains(&"signs"));
    assert!(!ids(ScriptListEnum::Devanagari, Some(ScriptListEnum::Romanized)).contains(&"signs"));
  }

  #[test]
  fn only_the_chosen_groups_are_kept() {
    let layout = select_groups(
      &build_layout(ScriptListEnum::Devanagari, None),
      &["svara", "numerals"],
    );
    let ids: Vec<Vec<&str>> = layout
      .sections
      .iter()
      .map(|s| s.groups.iter().map(|g| g.id).collect())
      .collect();
    assert_eq!(ids, vec![vec!["svara"], vec!["numerals"]]);
  }

  #[test]
  fn everything_takes_more_pages() {
    let layout = build_layout(ScriptListEnum::Devanagari, None);
    let all: Vec<&str> = CHART_PARTS.iter().map(|p| p.id).collect();
    let opts = ChartOptions {
      mode: ChartMode::Typing,
      paper: PaperSize::A4,
      alternates: true,
    };
    assert!(pdf_page_count(&layout, &opts, &all) > 1);
  }

  #[test]
  fn file_names() {
    assert_eq!(
      chart_file_name(ScriptListEnum::Devanagari, None, ChartFormat::Pdf),
      "devanagari-typing-chart.pdf"
    );
    assert_eq!(
      chart_file_name(
        ScriptListEnum::PurnaDevanagari,
        Some(ScriptListEnum::HarvardKyoto),
        ChartFormat::Png
      ),
      "purna-devanagari-vs-harvard-kyoto.png"
    );
  }
}
