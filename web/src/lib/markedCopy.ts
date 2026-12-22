// Builds "the marked answer sheet" as a PDF in the browser. Each page photo is drawn on a canvas with the same
// red ticks, crosses, pen-circled marks, handwritten comments and circled total as the on-screen sheet
// (same layout, same Kalam handwriting), then the finished pages go into one PDF.
import { fmtMarks, NOTE_SIZE, penCircle, seedOf, wavyLine, type PageMarks } from "./marks";

const RED = "#e0302a";
const HAND = "Kalam, cursive";
const MAX_EDGE = 1800; // px; keeps a 10-page sheet a few MB

export interface MarkedSheet {
  /** One image Blob per page (null for pages that can't be drawn on, which are skipped). */
  pages: (Blob | null)[];
  layout: PageMarks[];
  total: { score: number; max: number };
  /** The one-page report (marks, weak topics, what to practise) to put before the sheet. */
  summary?: Blob | null;
  /** Small grey label at the top of each page, e.g. "Roll 7 · Aarav Mehta" (for a whole-class file). */
  label?: string;
}

/** Draws one page's corrections onto a canvas of size W × H that already holds the page photo. */
export function drawMarks(ctx: CanvasRenderingContext2D, W: number, H: number, page: PageMarks | undefined, total: { score: number; max: number } | null) {
  const u = W / 600; // pen width scale
  ctx.save();
  ctx.strokeStyle = RED; ctx.fillStyle = RED; ctx.lineCap = "round"; ctx.lineJoin = "round";
  const path = (d: string, sx: number, sy: number, ox = 0, oy = 0) => {
    // Scale the path, not the pen: the line keeps the same width whatever the path's own units.
    ctx.save(); ctx.translate(ox, oy); ctx.scale(sx, sy); ctx.lineWidth = ctx.lineWidth / Math.max(sx, sy); ctx.stroke(new Path2D(d)); ctx.restore();
  };
  for (const [k, n] of (page?.notes ?? []).entries()) {
    ctx.lineWidth = 2.2 * u; ctx.globalAlpha = n.kind === "note" ? 0.5 : 0.85;
    ctx.setLineDash(n.kind === "partial" ? [7 * u, 5 * u] : []);
    path(wavyLine(n.x * 1000, (n.x + n.w) * 1000, (n.y + n.h) * 1000 + 2, 3, seedOf(n.qid) + k), W / 1000, H / 1000);
    ctx.setLineDash([]); ctx.globalAlpha = 1;
    // The comment, wrapped like the screen version, slightly tilted, with a soft white edge so it reads on lines.
    const size = NOTE_SIZE * W, lh = size * 1.25;
    ctx.font = `${size}px ${HAND}`; ctx.textBaseline = "top";
    const lines: string[] = [];
    for (const w of n.text.split(/\s+/)) {
      const cur = lines.length ? lines[lines.length - 1] : null;
      if (cur != null && ctx.measureText(`${cur} ${w}`).width <= n.tw * W) lines[lines.length - 1] = `${cur} ${w}`; else lines.push(w);
    }
    ctx.save(); ctx.translate(n.tx * W, n.ty * H + lh * 0.1); ctx.rotate(((((seedOf(n.qid) + k) % 2) - 1.8) * Math.PI) / 180);
    lines.forEach((l, i) => {
      ctx.lineWidth = size * 0.35; ctx.strokeStyle = "rgba(255,255,255,.8)"; ctx.strokeText(l, 0, i * lh);
      ctx.fillText(l, 0, i * lh);
    });
    ctx.restore(); ctx.strokeStyle = RED;
  }
  ctx.lineWidth = 2.6 * u;
  for (const m of page?.marks ?? []) {
    const x = m.x * W, y = m.y * H;
    if (m.kind === "cross") { const s = 0.03 * W / 18; path("M0 0 L18 18 M18 0 L0 18", s, s, x - 0.25 * 18 * s, y - 0.5 * 18 * s); }
    else { const s = (m.kind === "half" ? 0.034 : 0.042) * W / 28; path("M0 11 L8 20 L26 0", s, s, x - 0.25 * 28 * s, y - 0.65 * 24 * s); }
  }
  ctx.lineWidth = 1.9 * u;
  for (const c of page?.circles ?? []) {
    const w = 0.056 * W, h = 0.058 * W, x = c.x * W - w / 2, y = c.y * H - h / 2;
    path(penCircle(50, 50, 44, 46, seedOf(c.qid)), w / 100, h / 100, x, y);
    ctx.font = `${(c.text.length > 2 ? 0.027 : 0.036) * W}px ${HAND}`; ctx.textAlign = "center"; ctx.textBaseline = "middle";
    ctx.fillText(c.text, c.x * W, c.y * H + 0.003 * W); ctx.textAlign = "left";
  }
  if (total) {
    const d = 0.11 * W, cx = 0.86 * W, cy = 0.075 * H;
    ctx.save(); ctx.translate(cx, cy); ctx.rotate((-4 * Math.PI) / 180);
    path(penCircle(50, 50, 46, 47, 3.7), d / 100, d / 100, -d / 2, -d / 2);
    const fs = 0.048 * W;
    ctx.textAlign = "center"; ctx.textBaseline = "alphabetic";
    ctx.font = `${fs}px ${HAND}`; ctx.fillText(fmtMarks(total.score), 0, -fs * 0.12);
    ctx.fillRect(-d * 0.36, fs * 0.02, d * 0.72, 1.8 * u);
    ctx.font = `${fs * 0.78}px ${HAND}`; ctx.fillText(fmtMarks(total.max), 0, fs * 0.78);
    ctx.restore();
  }
  ctx.restore();
}

async function pageJpeg(blob: Blob, page: PageMarks | undefined, total: { score: number; max: number } | null, label?: string): Promise<{ bytes: Uint8Array; w: number; h: number }> {
  const bmp = await createImageBitmap(blob);
  const k = Math.min(1, MAX_EDGE / Math.max(bmp.width, bmp.height));
  const W = Math.round(bmp.width * k), H = Math.round(bmp.height * k);
  const c = document.createElement("canvas");
  c.width = W; c.height = H;
  const ctx = c.getContext("2d")!;
  ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, W, H); ctx.drawImage(bmp, 0, 0, W, H);
  bmp.close();
  drawMarks(ctx, W, H, page, total);
  if (label) { ctx.font = `${Math.round(W / 70)}px sans-serif`; ctx.fillStyle = "#73737f"; ctx.textBaseline = "top"; ctx.fillText(label, W / 50, H / 100); }
  const out = await new Promise<Blob>((ok, bad) => c.toBlob((b) => (b ? ok(b) : bad(new Error("Couldn't draw a page"))), "image/jpeg", 0.86));
  return { bytes: new Uint8Array(await out.arrayBuffer()), w: W, h: H };
}

/** The corrected answer sheets as one PDF: one student, or a whole class one after another. */
export async function markedCopyPdf(sheets: MarkedSheet[], title: string): Promise<Blob> {
  const { PDFDocument } = await import("pdf-lib");
  await Promise.all([document.fonts.load(`40px Kalam`), document.fonts.ready]).catch(() => undefined);
  const doc = await PDFDocument.create();
  doc.setTitle(title);
  let pagesAdded = 0;
  for (const { pages, layout, total, label, summary } of sheets) {
    if (summary) for (const p of await doc.copyPages(await PDFDocument.load(await summary.arrayBuffer()), [0])) doc.addPage(p);
    let first = true;
    for (const [i, blob] of pages.entries()) {
      if (!blob) continue;
      const jpg = await pageJpeg(blob, layout[i], first ? total : null, label);
      const img = await doc.embedJpg(jpg.bytes);
      const W = 595, H = (jpg.h / jpg.w) * W; // A4 width, keep the photo's shape
      doc.addPage([W, H]).drawImage(img, { x: 0, y: 0, width: W, height: H });
      pagesAdded++; first = false;
    }
  }
  if (!pagesAdded) throw new Error("This answer sheet has no pages that can be marked (old PDF upload). Re-upload it as photos or PDF to get a marked copy.");
  const out = await doc.save();
  return new Blob([out as unknown as BlobPart], { type: "application/pdf" });
}
