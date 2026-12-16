//! The Download menu of the typing help, the same as the web app's `TypingHelpDownload.svelte`:
//! the chart as an image or a PDF, a preview of it, and under "More options" the colours, the
//! paper, the alternates and the sections.

use super::HelpTab;
use super::TypingHelp;
use super::chart::draw::{ExportOptions, render_chart, render_preview};
use super::chart::{
  ChartFormat, ChartMode, ChartOptions, ChartTheme, PaperSize, available_parts, chart_file_name,
  default_parts, pdf_page_count,
};
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::checkbox::Checkbox;
use gpui_kit::component::popover::Popover;
use gpui_kit::component::{
  ActiveTheme as _, Disableable as _, Icon, IconName, Sizable as _, WindowExt as _, h_flex, v_flex,
};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
  Anchor, AnyElement, Context, Image, ImageFormat, InteractiveElement as _, IntoElement,
  ParentElement as _, SharedString, StatefulInteractiveElement as _, Styled as _, Window, div, img,
  px,
};
use std::path::PathBuf;
use std::sync::Arc;

/// The preview dialog's width, the width of a page in it and the height of its scroll area
fn preview_size(window: &Window) -> (f32, f32, f32) {
  let viewport = window.viewport_size();
  let dialog_w = (f32::from(viewport.width) - 48.).min(780.);
  let body_h = (f32::from(viewport.height) - 230.).max(240.);
  (dialog_w, dialog_w - 96., body_h)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Busy {
  Preview,
  Download,
}

/// The state of the Download menu
pub struct ChartMenu {
  pub open: bool,
  pub format: ChartFormat,
  pub theme: ChartTheme,
  pub paper: PaperSize,
  pub parts: Vec<&'static str>,
  /// follows "Show alternate keys" of the typing help
  pub alternates: bool,
  /// "More options" is open
  pub more: bool,
  pub busy: Option<Busy>,
  pub error: Option<SharedString>,
  /// the preview is closed by its Download button: the menu stays closed
  closing_for_download: bool,
}

impl Default for ChartMenu {
  fn default() -> Self {
    Self {
      open: false,
      format: ChartFormat::Png,
      theme: ChartTheme::Color,
      paper: PaperSize::A4,
      parts: default_parts(),
      alternates: true,
      more: false,
      busy: None,
      error: None,
      closing_for_download: false,
    }
  }
}

impl TypingHelp {
  fn chart_mode(&self) -> ChartMode {
    match self.tab {
      HelpTab::Typing => ChartMode::Typing,
      HelpTab::Compare => ChartMode::Compare,
    }
  }

  fn chart_options(&self) -> ExportOptions {
    ExportOptions {
      chart: ChartOptions {
        mode: self.chart_mode(),
        alternates: self.chart.alternates,
        paper: self.chart.paper,
      },
      format: self.chart.format,
      theme: self.chart.theme,
      parts: self.chart.parts.clone(),
    }
  }

  fn chart_is_default(&self) -> bool {
    let defaults = default_parts();
    self.chart.theme == ChartTheme::Color
      && self.chart.paper == PaperSize::A4
      && available_parts(&self.layout)
        .iter()
        .all(|p| self.chart.parts.contains(&p.id) == defaults.contains(&p.id))
  }

  fn chart_file_name(&self) -> String {
    chart_file_name(self.layout.script, self.layout.compare, self.chart.format)
  }

  /// Draws the chart off the main thread and shows it in a dialog
  fn chart_preview(&mut self, window: &mut Window, cx: &mut Context<Self>) {
    if self.chart.busy.is_some() {
      return;
    }
    self.chart.busy = Some(Busy::Preview);
    self.chart.error = None;
    cx.notify();
    let (layout, ex) = (self.layout.clone(), self.chart_options());
    let (name, format) = (self.chart_file_name(), self.chart.format);
    // drawn at the size the dialog shows it, in the screen's pixels
    let (_, image_w, _) = preview_size(window);
    let scale = image_w * window.scale_factor() / ex.chart.paper.size().0;
    cx.spawn_in(window, async move |this, cx| {
      let result = cx
        .background_executor()
        .spawn(async move { render_preview(&layout, &ex, scale) })
        .await;
      let _ = this.update_in(cx, |this, window, cx| {
        this.chart.busy = None;
        match result {
          Ok(pngs) => {
            this.chart.open = false;
            let images = pngs
              .into_iter()
              .map(|(bytes, w, h)| (Arc::new(Image::from_bytes(ImageFormat::Png, bytes)), w, h))
              .collect();
            this.open_chart_preview(images, name, format, window, cx);
          }
          Err(err) => this.chart.error = Some(format!("Couldn't make the preview: {err}").into()),
        }
        cx.notify();
      });
    })
    .detach();
  }

  /// Asks where to save the chart, then draws and writes it off the main thread
  fn chart_download(&mut self, window: &mut Window, cx: &mut Context<Self>) {
    if self.chart.busy.is_some() {
      return;
    }
    self.chart.open = false;
    self.chart.error = None;
    // busy from the save dialog on, so a second click starts nothing
    self.chart.busy = Some(Busy::Download);
    cx.notify();
    let (layout, ex) = (self.layout.clone(), self.chart_options());
    let dir = dirs::download_dir()
      .or_else(dirs::document_dir)
      .or_else(dirs::home_dir)
      .unwrap_or_else(|| PathBuf::from("."));
    let rx = cx.prompt_for_new_path(&dir, Some(&self.chart_file_name()));
    cx.spawn_in(window, async move |this, cx| {
      let Ok(Ok(Some(path))) = rx.await else {
        let _ = this.update(cx, |this, cx| {
          this.chart.busy = None;
          cx.notify();
        });
        return;
      };
      let result = cx
        .background_executor()
        .spawn(async move {
          let bytes = render_chart(&layout, &ex)?;
          std::fs::write(&path, bytes).map_err(|e| e.to_string())?;
          Ok::<_, String>(path)
        })
        .await;
      let _ = this.update_in(cx, |this, window, cx| {
        this.chart.busy = None;
        let message = match result {
          Ok(path) => format!("Saved {}", path.display()),
          Err(err) => format!("Couldn't save the chart: {err}"),
        };
        window.push_notification(message, cx);
        cx.notify();
      });
    })
    .detach();
  }

  fn open_chart_preview(
    &mut self,
    images: Vec<(Arc<Image>, u32, u32)>,
    name: String,
    format: ChartFormat,
    window: &mut Window,
    cx: &mut Context<Self>,
  ) {
    let view = cx.entity().downgrade();
    let (dialog_w, image_w, body_h) = preview_size(window);
    let subtitle: SharedString = if format == ChartFormat::Pdf && images.len() > 1 {
      format!("{name} · {} pages", images.len()).into()
    } else {
      name.into()
    };
    let download_label = match format {
      ChartFormat::Pdf => "Download PDF",
      ChartFormat::Png => "Download image",
    };
    // the menu comes back when the preview is closed, not after a download from it
    let reopen = {
      let view = view.clone();
      move |cx: &mut gpui_kit::App| {
        let _ = view.update(cx, |this, cx| {
          if !std::mem::take(&mut this.chart.closing_for_download) {
            this.chart.open = true;
          }
          cx.notify();
        });
      }
    };
    window.open_dialog(cx, move |dialog, _, cx| {
      let theme = cx.theme();
      let reopen_on_close = reopen.clone();
      let reopen_on_button = reopen.clone();
      let view = view.clone();
      dialog
        .w(px(dialog_w))
        .title(
          v_flex().gap_0p5().child(div().child("Preview")).child(
            div()
              .text_xs()
              .font_weight(gpui_kit::FontWeight::NORMAL)
              .text_color(theme.muted_foreground)
              .child(subtitle.clone()),
          ),
        )
        .child(
          div()
            .id("chart-preview")
            .h(px(body_h))
            .overflow_y_scroll()
            .rounded(px(8.))
            .bg(theme.muted.opacity(0.6))
            .p_3()
            .child(
              v_flex()
                .gap_3()
                .items_center()
                .children(images.iter().map(|(image, w, h)| {
                  let width = image_w - 24.;
                  div().rounded(px(2.)).shadow_md().child(
                    img(image.clone())
                      .w(px(width))
                      .h(px(width * *h as f32 / *w as f32)),
                  )
                })),
            ),
        )
        .footer(
          h_flex()
            .w_full()
            .justify_end()
            .gap_2()
            .child(
              Button::new("chart-preview-close")
                .outline()
                .small()
                .label("Close")
                .on_click(move |_, window, cx| {
                  window.close_dialog(cx);
                  reopen_on_button(cx);
                }),
            )
            .child(
              Button::new("chart-preview-download")
                .primary()
                .small()
                .icon(Icon::new(gpui_kit::assets::IconName::Download))
                .label(download_label)
                .on_click(move |_, window, cx| {
                  let _ = view.update(cx, |this, _| this.chart.closing_for_download = true);
                  window.close_dialog(cx);
                  let _ = view.update(cx, |this, cx| {
                    this.chart.closing_for_download = false;
                    this.chart_download(window, cx);
                  });
                }),
            ),
        )
        .on_close(move |_, _, cx| reopen_on_close(cx))
    });
  }

  /// A row of two or three choices, like the web app's segmented control
  fn chart_segment<T: Copy + PartialEq + 'static>(
    &self,
    id: &'static str,
    value: T,
    options: Vec<(T, &'static str, Option<Icon>)>,
    set: fn(&mut ChartMenu, T),
    cx: &mut Context<Self>,
  ) -> AnyElement {
    let theme = cx.theme().clone();
    h_flex()
      .flex_1()
      .p(px(2.))
      .gap_0p5()
      .rounded(px(6.))
      .bg(theme.muted)
      .children(
        options
          .into_iter()
          .enumerate()
          .map(|(ix, (v, label, icon))| {
            let active = v == value;
            h_flex()
              .id(SharedString::from(format!("{id}-{ix}")))
              .flex_1()
              .h(px(26.))
              .gap_1p5()
              .items_center()
              .justify_center()
              .rounded(px(4.))
              .text_xs()
              .cursor_pointer()
              .map(|el| {
                if active {
                  el.bg(theme.background)
                    .text_color(theme.foreground)
                    .font_weight(gpui_kit::FontWeight::MEDIUM)
                    .shadow_xs()
                } else {
                  el.text_color(theme.muted_foreground)
                    .hover(|s| s.text_color(theme.foreground))
                }
              })
              .on_click(cx.listener(move |this, _, _, cx| {
                set(&mut this.chart, v);
                cx.notify();
              }))
              .when_some(icon, |el, icon| el.child(icon.size(px(13.))))
              .child(label)
          }),
      )
      .into_any_element()
  }

  fn chart_menu_body(&self, cx: &mut Context<Self>) -> AnyElement {
    let theme = cx.theme().clone();
    let mode = self.chart_mode();
    let available = available_parts(&self.layout);
    let chosen = available
      .iter()
      .filter(|p| self.chart.parts.contains(&p.id))
      .count();
    let opts = self.chart_options().chart;
    let pages = pdf_page_count(&self.layout, &opts, &self.chart.parts);
    let mut hint = match self.chart.format {
      ChartFormat::Pdf if pages == 1 => format!("{}, fits on one page", self.chart.paper.label()),
      ChartFormat::Pdf => format!("{}, {pages} pages", self.chart.paper.label()),
      ChartFormat::Png if pages == 1 => "PNG, one page".to_string(),
      ChartFormat::Png => format!("PNG, one long image. Choose PDF to print it on {pages} pages."),
    };
    if chosen < available.len() {
      hint.push_str(&format!(" · {chosen} of {} sections", available.len()));
    }
    let busy = self.chart.busy;
    let label = |text: &'static str| {
      div()
        .w(px(56.))
        .flex_none()
        .text_xs()
        .text_color(theme.muted_foreground)
        .child(text)
    };

    let format = self.chart_segment(
      "chart-format",
      self.chart.format,
      vec![
        (
          ChartFormat::Png,
          "Image",
          Some(Icon::new(gpui_kit::assets::IconName::Image)),
        ),
        (
          ChartFormat::Pdf,
          "PDF",
          Some(Icon::new(gpui_kit::assets::IconName::FileText)),
        ),
      ],
      |m, v| m.format = v,
      cx,
    );

    let more = v_flex()
      .border_t_1()
      .border_color(theme.border)
      .px_3()
      .child(
        h_flex()
          .id("chart-more")
          .py_2()
          .justify_between()
          .items_center()
          .text_xs()
          .text_color(theme.muted_foreground)
          .cursor_pointer()
          .hover(|s| s.text_color(theme.foreground))
          .on_click(cx.listener(|this, _, _, cx| {
            this.chart.more = !this.chart.more;
            cx.notify();
          }))
          .child("More options")
          .child(
            Icon::new(if self.chart.more {
              IconName::ChevronUp
            } else {
              IconName::ChevronDown
            })
            .size(px(14.)),
          ),
      )
      .when(self.chart.more, |el| {
        let colours = self.chart_segment(
          "chart-theme",
          self.chart.theme,
          vec![
            (ChartTheme::Color, "Colour", None),
            (ChartTheme::Mono, "B & W", None),
          ],
          |m, v| m.theme = v,
          cx,
        );
        let paper = self.chart_segment(
          "chart-paper",
          self.chart.paper,
          vec![
            (PaperSize::A4, "A4", None),
            (PaperSize::Letter, "Letter", None),
          ],
          |m, v| m.paper = v,
          cx,
        );
        let is_default = self.chart_is_default();
        el.child(
          v_flex()
            .gap_2()
            .pb_3()
            .child(
              h_flex()
                .gap_2()
                .items_center()
                .child(label("Colours"))
                .child(colours),
            )
            .child(
              h_flex()
                .gap_2()
                .items_center()
                .child(label("Paper"))
                .child(paper),
            )
            .child(
              Checkbox::new("chart-alternates")
                .small()
                .label(match mode {
                  ChartMode::Typing => "Alternate keys",
                  ChartMode::Compare => "Alternate spellings",
                })
                .checked(self.chart.alternates)
                .on_change(cx.listener(|this, checked: &bool, _, cx| {
                  this.chart.alternates = *checked;
                  cx.notify();
                })),
            )
            .child(
              h_flex()
                .justify_between()
                .items_center()
                .text_xs()
                .child(div().text_color(theme.muted_foreground).child("Sections"))
                .when(!is_default, |el| {
                  el.child(
                    div()
                      .id("chart-reset")
                      .text_color(theme.primary)
                      .cursor_pointer()
                      .hover(|s| s.underline())
                      .on_click(cx.listener(|this, _, _, cx| {
                        this.chart.theme = ChartTheme::Color;
                        this.chart.paper = PaperSize::A4;
                        this.chart.parts = default_parts();
                        this.chart.alternates = this.show_alternates;
                        cx.notify();
                      }))
                      .child("Reset"),
                  )
                }),
            )
            .child(
              h_flex()
                .flex_wrap()
                .gap_y_1p5()
                .children(available.iter().map(|part| {
                  let id = part.id;
                  div().w(px(138.)).child(
                    Checkbox::new(SharedString::from(format!("chart-part-{id}")))
                      .small()
                      .label(part.label)
                      .checked(self.chart.parts.contains(&id))
                      .on_change(cx.listener(move |this, checked: &bool, _, cx| {
                        this.chart.parts.retain(|p| *p != id);
                        if *checked {
                          this.chart.parts.push(id);
                        }
                        cx.notify();
                      })),
                  )
                })),
            ),
        )
      });

    let none = chosen == 0;
    let actions = v_flex()
      .gap_1p5()
      .p_3()
      .border_t_1()
      .border_color(theme.border)
      .child(
        h_flex()
          .gap_1p5()
          .child(
            Button::new("chart-preview")
              .outline()
              .small()
              .icon(IconName::Eye)
              .label("Preview")
              .loading(busy == Some(Busy::Preview))
              .disabled(busy.is_some() || none)
              .on_click(cx.listener(|this, _, window, cx| this.chart_preview(window, cx))),
          )
          .child(
            Button::new("chart-download")
              .primary()
              .small()
              .flex_1()
              .icon(Icon::new(gpui_kit::assets::IconName::Download))
              .label(match self.chart.format {
                ChartFormat::Pdf => "PDF",
                ChartFormat::Png => "Image",
              })
              .loading(busy == Some(Busy::Download))
              .disabled(busy.is_some() || none)
              .on_click(cx.listener(|this, _, window, cx| this.chart_download(window, cx))),
          ),
      )
      .when(none, |el| {
        el.child(
          div()
            .text_xs()
            .text_color(theme.muted_foreground)
            .child("Choose at least one section."),
        )
      })
      .when_some(self.chart.error.clone(), |el, error| {
        el.child(div().text_xs().text_color(theme.danger).child(error))
      });

    v_flex()
      .w(px(300.))
      .child(
        v_flex().gap_1p5().p_3().child(format).child(
          div()
            .text_xs()
            .text_color(theme.muted_foreground)
            .child(hint),
        ),
      )
      .child(more)
      .child(actions)
      .into_any_element()
  }

  /// The Download button of the toolbar and its menu
  /// (only the icon on the Compare tab, where the row is full)
  pub(super) fn chart_menu(&self, cx: &mut Context<Self>) -> impl IntoElement {
    let icon_only = self.tab == HelpTab::Compare;
    let view = cx.entity().downgrade();
    let busy = self.chart.busy.is_some();
    Popover::new("chart-menu")
      .anchor(Anchor::TopRight)
      .open(self.chart.open)
      .on_open_change(move |open, _, cx| {
        let open = *open;
        let _ = view.update(cx, |this, cx| {
          this.chart.open = open;
          cx.notify();
        });
      })
      .trigger(
        Button::new("chart-menu-btn")
          .outline()
          .small()
          .icon(Icon::new(gpui_kit::assets::IconName::Download))
          .when(!icon_only, |b| b.label("Download"))
          .loading(busy)
          .tooltip("Download as an image or a PDF"),
      )
      .p_0()
      .child(self.chart_menu_body(cx))
  }
}
