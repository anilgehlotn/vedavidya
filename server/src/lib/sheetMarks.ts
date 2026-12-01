// Where to draw a teacher-style correction on each answer-sheet page: a tick or cross at the end of each
// answer, the marks circled in the right margin, short red comments next to the mistake, and the total
// circled at the top of the first page. Used by the on-screen sheet, the in-browser marked copy and the
// server's PDF report (the web app imports this file), so all three look the same.
// Everything is a fraction of the page width (x) or height (y). Self-contained: no imports.

export type MarkKind = "tick" | "half" | "cross";
export interface Mark { qid: string; kind: MarkKind; x: number; y: number }
export interface Circle { qid: string; text: string; x: number; y: number }
export interface Box { qid: string; top: number; bottom: number }
/** A short red comment. (x, y, w, h) is the bit of working it refers to (underlined); the comment itself is
 *  written at (tx, ty) (its top-left corner), wrapping at `tw` of the page width. */
export interface Note { qid: string; text: string; x: number; y: number; w: number; h: number; kind: "tick" | "cross" | "partial" | "note"; tx: number; ty: number; tw: number; side: boolean }
export interface PageMarks { marks: Mark[]; circles: Circle[]; boxes: Box[]; notes: Note[] }

interface EvLike {
  questions: { question_id: string; attempted: boolean; marks_awarded: number; max_marks: number;
    location?: { page: number; top: number; bottom: number; mark_x: number; mark_y: number };
    annotations?: { page: number; bbox: { x: number; y: number; w: number; h: number }; text: string; mark: "tick" | "cross" | "partial" | "note" }[] }[];
}
interface SectionLike { questions: { id: string; type: string }[] }

/** Comment text size as a fraction of the page width, and the rough width of one handwritten letter. */
export const NOTE_SIZE = 0.026;
const CHAR_W = NOTE_SIZE * 0.47;
/** Comments stay left of this line, clear of the circled marks in the margin. */
const RIGHT_EDGE = 0.86;

const clamp = (v: unknown, lo: number, hi: number, dflt: number) => (typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : dflt);
export const fmtMarks = (n: number) => (Math.round(n * 2) / 2).toString();
export const noteText = (s: string) => s.replace(/\$/g, "").replace(/\\(frac|cdot|times)/g, (_, k) => (k === "frac" ? "" : k === "cdot" ? "·" : "×")).replace(/[{}]/g, "").trim();

/** Marks per page (0-based page index). Questions without a location are left off the sheet.
 *  Like a teacher, a block of objective questions (MCQ / numerical) on a page gets one circled subtotal
 *  instead of a circle on every answer; written answers get their own circled marks in the margin. */
export function layoutMarks(ev: EvLike | null, pageCount: number, sections: SectionLike[] = []): PageMarks[] {
  const objectiveSection = new Map<string, string>();
  sections.forEach((sec, i) => {
    if (sec.questions.length > 1 && sec.questions.every((q) => q.type === "mcq" || q.type === "numeric"))
      for (const q of sec.questions) objectiveSection.set(q.id, `s${i}`);
  });
  const groups = new Map<string, { page: number; ys: number[]; xs: number[]; total: number; first: string }>();
  const pages: PageMarks[] = Array.from({ length: pageCount }, () => ({ marks: [], circles: [], boxes: [], notes: [] }));
  for (const q of ev?.questions ?? []) {
    for (const a of q.attempted ? q.annotations ?? [] : []) {
      const pg = Math.round(a.page) - 1;
      const text = noteText(a.text ?? "").slice(0, 70);
      if (pg < 0 || pg >= pageCount || !text || a.mark === "tick") continue;
      const x = clamp(a.bbox?.x, 0, 0.9, 0.1), y = clamp(a.bbox?.y, 0, 0.97, 0.5);
      pages[pg].notes.push({ qid: q.question_id, text, kind: a.mark, x, y, w: clamp(a.bbox?.w, 0.02, 0.95 - x, 0.3), h: clamp(a.bbox?.h, 0.005, 0.5, 0.03), tx: 0, ty: 0, tw: 0, side: false });
    }
    const loc = q.location;
    const page = Math.round(loc?.page ?? 0) - 1;
    if (!loc || page < 0 || page >= pageCount || !q.attempted) continue;
    const kind: MarkKind = q.marks_awarded >= q.max_marks ? "tick" : q.marks_awarded <= 0 ? "cross" : "half";
    const y = clamp(loc.mark_y, 0.02, 0.98, clamp(loc.bottom, 0, 1, 0.5));
    pages[page].marks.push({ qid: q.question_id, kind, x: clamp(loc.mark_x, 0.04, 0.84, 0.8), y });
    const top = clamp(loc.top, 0, 1, y - 0.03), bottom = clamp(loc.bottom, top, 1, y + 0.02);
    pages[page].boxes.push({ qid: q.question_id, top, bottom });
    const grp = objectiveSection.get(q.question_id);
    if (grp) {
      const k = `${grp}:${page}`;
      const g = groups.get(k) ?? { page, ys: [], xs: [], total: 0, first: q.question_id };
      g.ys.push(y); g.xs.push(clamp(loc.mark_x, 0, 1, 0.5)); g.total += q.marks_awarded; groups.set(k, g);
    } else pages[page].circles.push({ qid: q.question_id, text: fmtMarks(q.marks_awarded), x: 0.92, y: (top + bottom) / 2 });
  }
  // Unattempted objective questions still count (as 0) toward the section, so nothing to add for them.
  for (const g of groups.values()) {
    const mid = (Math.min(...g.ys) + Math.max(...g.ys)) / 2;
    pages[g.page].circles.push({ qid: g.first, text: fmtMarks(g.total), x: Math.min(0.8, Math.max(...g.xs) + 0.12), y: mid });
  }
  pages.forEach((p, i) => {
    // Keep circled marks from overlapping each other (and the total on the first page).
    const margin = p.circles.filter((c) => c.x >= 0.9).sort((a, b) => a.y - b.y);
    let last = i === 0 ? 0.16 : -1;
    for (const c of margin) { c.y = Math.min(0.97, Math.max(c.y, last + 0.06)); last = c.y; }
    placeNotes(p);
  });
  return pages;
}

/** Where each comment is written. Like a teacher: beside the underlined working when the line has room
 *  (after any tick drawn there), otherwise just below it; and never on top of another comment. */
function placeNotes(p: PageMarks) {
  const taken: { x0: number; x1: number; y0: number; y1: number }[] = [];
  const lineH = NOTE_SIZE * 1.25 * 0.75; // in page-height units, assuming a roughly A4-shaped page
  const hits = (r: { x0: number; x1: number; y0: number; y1: number }) => taken.some((t) => r.x0 < t.x1 && t.x0 < r.x1 && r.y0 < t.y1 && t.y0 < r.y1);
  for (const n of [...p.notes].sort((a, b) => a.y - b.y)) {
    const width = n.text.length * CHAR_W;
    const midY = n.y + n.h / 2;
    // Skip past a tick or cross drawn on the same line, so the comment doesn't run through it.
    const tickEnd = Math.max(0, ...p.marks.filter((m) => Math.abs(m.y - midY) < 0.03 && m.x > n.x).map((m) => m.x + 0.05));
    const start = Math.max(n.x + n.w + 0.025, tickEnd);
    // Beside the working: on one line if it fits, else wrapped over two or three lines when there is room.
    const room = RIGHT_EDGE - start;
    const sideLines = room > 0 ? Math.ceil(width / room) : 99;
    if (room >= 0.16 && sideLines <= 3) {
      const ty = midY - (lineH * sideLines) / 2 - lineH * 0.05;
      const r = { x0: start, x1: start + Math.min(width, room), y0: ty, y1: ty + lineH * sideLines };
      if (!hits(r)) { Object.assign(n, { side: sideLines === 1, tx: start, ty: Math.max(0, ty), tw: room }); taken.push(r); continue; }
    }
    const tw = Math.max(0.3, RIGHT_EDGE - n.x);
    const tx = Math.min(n.x, RIGHT_EDGE - tw);
    const lines = Math.max(1, Math.ceil(width / tw));
    let ty = n.y + n.h + 0.004;
    const box = () => ({ x0: tx, x1: tx + Math.min(width, tw), y0: ty, y1: ty + lines * lineH });
    for (let k = 0; k < 4 && hits(box()); k++) ty += lineH;
    Object.assign(n, { side: false, tx, ty: Math.min(ty, 0.97 - lines * lineH), tw });
    taken.push(box());
  }
}

/** True when at least one answer has a position, i.e. the sheet was marked with positions. */
export const hasPositions = (ev: EvLike | null) => Boolean(ev?.questions.some((q) => (q.location?.page ?? 0) > 0));

/** A hand-drawn-looking path (no straight ruler lines): a gently wavy underline from x0 to x1 at y, as an SVG
 *  path string. `seed` keeps the wobble the same every time the same note is drawn. */
export function wavyLine(x0: number, x1: number, y: number, amp: number, seed: number): string {
  const n = Math.max(2, Math.round((x1 - x0) / (amp * 14)));
  let d = `M ${x0.toFixed(2)} ${y.toFixed(2)}`;
  for (let i = 1; i <= n; i++) {
    const x = x0 + ((x1 - x0) * i) / n, wob = Math.sin(seed * 7.1 + i * 2.3) * amp;
    d += ` Q ${(x - (x1 - x0) / n / 2).toFixed(2)} ${(y + wob).toFixed(2)} ${x.toFixed(2)} ${(y - wob * 0.3).toFixed(2)}`;
  }
  return d;
}

/** A pen circle: a closed loop that isn't a perfect ellipse and overshoots its start a little. Centre (cx, cy). */
export function penCircle(cx: number, cy: number, rx: number, ry: number, seed: number): string {
  const pts: string[] = [];
  const start = -1.9 + Math.sin(seed) * 0.4, steps = 26;
  for (let i = 0; i <= steps + 3; i++) {
    const t = start + (i / steps) * Math.PI * 2;
    const k = 1 + Math.sin(seed * 3.3 + t * 2) * 0.04 + (i > steps ? 0.06 : 0);
    pts.push(`${(cx + Math.cos(t) * rx * k).toFixed(2)} ${(cy + Math.sin(t) * ry * k).toFixed(2)}`);
  }
  return `M ${pts[0]} L ${pts.slice(1).join(" L ")}`;
}

/** Stable small number from an id, for the wobble. */
export const seedOf = (s: string) => { let h = 7; for (const c of s) h = (h * 31 + c.charCodeAt(0)) % 9973; return h / 97; };
