/**
 * A minimal PDF writer: one image filling each page. The chart is drawn on a canvas (where
 * the browser shapes the Indic text), so a PDF library, which would have to shape it again,
 * is not needed.
 */

export type PdfImage = {
  /** pixels */
  width: number;
  height: number;
  /** `FlateDecode`: zlib compressed 8 bit RGB, `DCTDecode`: a JPEG file */
  filter: 'FlateDecode' | 'DCTDecode';
  data: Uint8Array;
};

/** A page of `width` x `height` points with an image on all of it */
export type PdfPage = { width: number; height: number; image: PdfImage };

const encoder = new TextEncoder();

/** A PDF string literal, the text is kept to printable ASCII */
const pdfString = (text: string) =>
  '(' + text.replace(/[^\x20-\x7e]/g, '?').replace(/[\\()]/g, (c) => '\\' + c) + ')';

const num = (n: number) => String(Math.round(n * 100) / 100);

export function buildPdf(pages: PdfPage[], info: { title?: string; creator?: string } = {}) {
  const chunks: Uint8Array[] = [];
  let length = 0;
  const offsets: number[] = [];
  const push = (part: string | Uint8Array) => {
    const bytes = typeof part === 'string' ? encoder.encode(part) : part;
    chunks.push(bytes);
    length += bytes.length;
  };
  const object = (id: number, body: string, stream?: Uint8Array) => {
    offsets[id] = length;
    push(`${id} 0 obj\n${body}\n`);
    if (stream) {
      push('stream\n');
      push(stream);
      push('\nendstream\n');
    }
    push('endobj\n');
  };

  // 1 catalog, 2 page tree, 3 info, then page, content and image of each page
  const pageId = (i: number) => 4 + i * 3;
  // the comment with bytes over 127 marks the file as binary
  push(new Uint8Array([...encoder.encode('%PDF-1.4\n%'), 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));

  object(1, '<< /Type /Catalog /Pages 2 0 R >>');
  object(
    2,
    `<< /Type /Pages /Kids [${pages.map((_, i) => `${pageId(i)} 0 R`).join(' ')}] /Count ${pages.length} >>`
  );
  const info_entries = [
    info.title ? `/Title ${pdfString(info.title)}` : '',
    info.creator ? `/Creator ${pdfString(info.creator)}` : ''
  ].join(' ');
  object(3, `<< ${info_entries} >>`);

  pages.forEach((page, i) => {
    const id = pageId(i);
    const { image } = page;
    object(
      id,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${num(page.width)} ${num(page.height)}] ` +
        `/Resources << /XObject << /Im0 ${id + 2} 0 R >> >> /Contents ${id + 1} 0 R >>`
    );
    const content = encoder.encode(`q ${num(page.width)} 0 0 ${num(page.height)} 0 0 cm /Im0 Do Q`);
    object(id + 1, `<< /Length ${content.length} >>`, content);
    object(
      id + 2,
      `<< /Type /XObject /Subtype /Image /Width ${image.width} /Height ${image.height} ` +
        `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /${image.filter} /Length ${image.data.length} >>`,
      image.data
    );
  });

  const count = pageId(pages.length);
  const xref_offset = length;
  let xref = `xref\n0 ${count}\n0000000000 65535 f \n`;
  for (let id = 1; id < count; id++) xref += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`;
  push(xref);
  push(`trailer\n<< /Size ${count} /Root 1 0 R /Info 3 0 R >>\nstartxref\n${xref_offset}\n%%EOF\n`);

  const out = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}
