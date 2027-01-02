//! A minimal PDF writer: one image filling each page, the same as the web app's `chart/pdf.ts`.
//! The chart is drawn as an image (where the Indic text is shaped), so a PDF library, which
//! would have to shape it again, is not needed.

use std::io::Write as _;

/// A page image: zlib compressed 8 bit RGB
pub struct PdfImage {
  pub width: u32,
  pub height: u32,
  pub data: Vec<u8>,
}

/// A page of `width` x `height` points with an image on all of it
pub struct PdfPage {
  pub width: f32,
  pub height: f32,
  pub image: PdfImage,
}

/// The RGB of premultiplied RGBA pixels on white (the chart is opaque), zlib compressed
pub fn compress_rgb(rgba: &[u8], width: u32, height: u32) -> PdfImage {
  let mut rgb = Vec::with_capacity((width * height * 3) as usize);
  for px in rgba.as_chunks::<4>().0 {
    rgb.extend_from_slice(&px[..3]);
  }
  let mut encoder = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::default());
  encoder.write_all(&rgb).expect("writing to memory");
  PdfImage {
    width,
    height,
    data: encoder.finish().expect("writing to memory"),
  }
}

/// A PDF string literal, the text is kept to printable ASCII
fn pdf_string(text: &str) -> String {
  let mut out = String::from("(");
  for c in text.chars() {
    match c {
      '\\' | '(' | ')' => {
        out.push('\\');
        out.push(c);
      }
      ' '..='~' => out.push(c),
      _ => out.push('?'),
    }
  }
  out.push(')');
  out
}

fn num(n: f32) -> String {
  let rounded = (n * 100.).round() / 100.;
  format!("{rounded}")
}

pub fn build_pdf(pages: &[PdfPage], title: &str, creator: &str) -> Vec<u8> {
  let mut out: Vec<u8> = Vec::new();
  let mut offsets: Vec<usize> = vec![0];
  // the comment with bytes over 127 marks the file as binary
  out.extend_from_slice(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n");

  let mut object = |out: &mut Vec<u8>, id: usize, body: &str, stream: Option<&[u8]>| {
    if offsets.len() <= id {
      offsets.resize(id + 1, 0);
    }
    offsets[id] = out.len();
    out.extend_from_slice(format!("{id} 0 obj\n{body}\n").as_bytes());
    if let Some(stream) = stream {
      out.extend_from_slice(b"stream\n");
      out.extend_from_slice(stream);
      out.extend_from_slice(b"\nendstream\n");
    }
    out.extend_from_slice(b"endobj\n");
  };

  // 1 catalog, 2 page tree, 3 info, then page, content and image of each page
  let page_id = |i: usize| 4 + i * 3;
  object(&mut out, 1, "<< /Type /Catalog /Pages 2 0 R >>", None);
  let kids: Vec<String> = (0..pages.len())
    .map(|i| format!("{} 0 R", page_id(i)))
    .collect();
  object(
    &mut out,
    2,
    &format!(
      "<< /Type /Pages /Kids [{}] /Count {} >>",
      kids.join(" "),
      pages.len()
    ),
    None,
  );
  object(
    &mut out,
    3,
    &format!(
      "<< /Title {} /Creator {} >>",
      pdf_string(title),
      pdf_string(creator)
    ),
    None,
  );
  for (i, page) in pages.iter().enumerate() {
    let id = page_id(i);
    let (w, h) = (num(page.width), num(page.height));
    object(
      &mut out,
      id,
      &format!(
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {w} {h}] /Resources << /XObject << /Im0 {} 0 R >> >> /Contents {} 0 R >>",
        id + 2,
        id + 1
      ),
      None,
    );
    let content = format!("q {w} 0 0 {h} 0 0 cm /Im0 Do Q");
    object(
      &mut out,
      id + 1,
      &format!("<< /Length {} >>", content.len()),
      Some(content.as_bytes()),
    );
    let image = &page.image;
    object(
      &mut out,
      id + 2,
      &format!(
        "<< /Type /XObject /Subtype /Image /Width {} /Height {} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length {} >>",
        image.width,
        image.height,
        image.data.len()
      ),
      Some(&image.data),
    );
  }

  let count = page_id(pages.len());
  let xref_offset = out.len();
  let mut xref = format!("xref\n0 {count}\n0000000000 65535 f \n");
  for offset in &offsets[1..count] {
    xref.push_str(&format!("{offset:010} 00000 n \n"));
  }
  out.extend_from_slice(xref.as_bytes());
  out.extend_from_slice(
    format!(
      "trailer\n<< /Size {count} /Root 1 0 R /Info 3 0 R >>\nstartxref\n{xref_offset}\n%%EOF\n"
    )
    .as_bytes(),
  );
  out
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn the_cross_reference_table_points_at_the_objects() {
    let page = || PdfPage {
      width: 595.28,
      height: 841.89,
      image: compress_rgb(&[255; 2 * 4], 2, 1),
    };
    let bytes = build_pdf(
      &[page(), page()],
      "Devanagari (a) \\ test ॐ",
      "Lipi Lekhika",
    );
    let text = String::from_utf8_lossy(&bytes).to_string();
    assert!(text.starts_with("%PDF-1.4"));
    assert!(text.trim_end().ends_with("%%EOF"));
    assert!(text.contains("/Count 2"));
    assert!(text.contains("/Title (Devanagari \\(a\\) \\\\ test ?)"));

    let startxref: usize = text
      .split("startxref\n")
      .nth(1)
      .unwrap()
      .lines()
      .next()
      .unwrap()
      .parse()
      .unwrap();
    assert_eq!(&bytes[startxref..startxref + 4], b"xref");
    let xref = String::from_utf8_lossy(&bytes[startxref..]).to_string();
    let offsets: Vec<usize> = xref
      .lines()
      .filter(|l| l.ends_with(" n "))
      .map(|l| l[..10].parse().unwrap())
      .collect();
    assert_eq!(offsets.len(), 3 + 2 * 3);
    for (i, offset) in offsets.iter().enumerate() {
      assert!(bytes[*offset..].starts_with(format!("{} 0 obj", i + 1).as_bytes()));
    }
  }
}
