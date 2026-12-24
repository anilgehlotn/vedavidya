// Prepares pages for the AI: hides the name box, straightens small tilts, and evens out the light. Positions the models
// give are turned back into positions on the original page, so the marked sheet is drawn in the right place.
import path from "node:path";
import sharp, { type SharpOptions } from "sharp";
import { AppError } from "../lib/errors.js";
import { storage } from "../lib/storage.js";
import { PAGE_EDGE } from "./config.js";

export interface MaskBox { page: "first" | "all"; x: number; y: number; w: number; h: number }
export interface Page { n: number; jpeg: Buffer; /** Size sent, and how it was turned from the original (degrees). */ width: number; height: number; angle: number; w0: number; h0: number }

/** The tilt of the writing, −5° to 5°: at the right angle, lines of text give the sharpest dark and light rows. */
export async function tilt(img: Buffer, opts?: SharpOptions): Promise<number> {
  const { data, info } = await sharp(img, opts).greyscale().normalise().resize({ width: 500, height: 700, fit: "inside" }).raw().toBuffer({ resolveWithObject: true });
  const dark: [number, number][] = [];
  for (let y = 4; y < info.height - 4; y++) for (let x = 4; x < info.width - 4; x++) if (data[y * info.width + x] < 110) dark.push([x, y]);
  if (dark.length < 200 || dark.length > info.width * info.height * 0.4) return 0; // blank or too dark to tell
  const score = (deg: number) => {
    const t = Math.tan((deg * Math.PI) / 180), rows = new Float64Array(info.height * 2);
    for (const [x, y] of dark) rows[Math.round(y - x * t) + (info.height >> 1)]++;
    let s = 0; for (let i = 1; i < rows.length; i++) s += (rows[i] - rows[i - 1]) ** 2;
    return s;
  };
  const flat = score(0); let best = 0, top = flat;
  for (let d = -5; d <= 5; d += 0.5) { const s = score(d); if (s > top) { top = s; best = d; } }
  return Math.abs(best) >= 1 && top > flat * 1.3 ? best : 0; // only a clear tilt is corrected
}

const PAD = 0.02; // photos are never framed exactly alike: hide a little more than the marked box
/** One page, ready to send. The box is painted over before anything else is done to the image. */
export async function preparePage(key: string, n: number, masks: MaskBox[]): Promise<Page> {
  if (path.extname(key).toLowerCase() === ".pdf") throw new AppError("FILE_PROBLEM", "This sheet was uploaded in an old format. Upload it again to use Budget ₹5.");
  const upright = await sharp(await storage.read(key), { failOn: "none" }).rotate().flatten({ background: "#ffffff" }).toColourspace("srgb").raw().toBuffer({ resolveWithObject: true });
  const { width: W, height: H, channels } = upright.info, raw = { raw: { width: W, height: H, channels } }; // kept as plain pixels: packing them as PNG in between is slow
  const boxes = masks.filter((m) => m.page === "all" || n === 1).map((m) => {
    const left = Math.max(0, Math.floor((m.x - PAD) * W)), top = Math.max(0, Math.floor((m.y - PAD) * H));
    const width = Math.min(W - left, Math.ceil((m.w + 2 * PAD) * W)), height = Math.min(H - top, Math.ceil((m.h + 2 * PAD) * H));
    return { left, top, width, height };
  }).filter((b) => b.width > 0 && b.height > 0);
  const masked = boxes.length ? await sharp(upright.data, raw).composite(await Promise.all(boxes.map(async (b) =>
    ({ input: await sharp({ create: { width: b.width, height: b.height, channels: 3, background: "#d9d9d9" } }).png().toBuffer(), left: b.left, top: b.top })))).removeAlpha().raw().toBuffer() : upright.data;
  const angle = await tilt(masked, raw);
  const page = sharp(masked, raw); if (angle) page.rotate(-angle, { background: "#ffffff" });
  const { data, info } = await page.resize({ width: PAGE_EDGE, height: PAGE_EDGE, fit: "inside", withoutEnlargement: true })
    .normalise({ lower: 1, upper: 99 }).jpeg({ quality: 82 }).toBuffer({ resolveWithObject: true });
  return { n, jpeg: data, width: info.width, height: info.height, angle, w0: W, h0: H };
}
/** A point on the page that was sent → the same point on the original page (both as fractions). */
export function toOriginal(p: Pick<Page, "angle" | "w0" | "h0">, x: number, y: number): { x: number; y: number } {
  if (!p.angle) return { x, y };
  const a = (p.angle * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
  const W = p.w0 * Math.abs(c) + p.h0 * Math.abs(s), H = p.w0 * Math.abs(s) + p.h0 * Math.abs(c);
  const dx = (x - 0.5) * W, dy = (y - 0.5) * H, clamp = (v: number) => Math.min(1, Math.max(0, v));
  return { x: clamp((dx * c - dy * s) / p.w0 + 0.5), y: clamp((dx * s + dy * c) / p.h0 + 0.5) };
}
/** The full-width strip of a page holding an answer, with some space around it, and the most tokens it can cost at Claude. */
export async function crop(p: Page, top: number, bottom: number): Promise<{ jpeg: Buffer; tokens: number }> {
  const y0 = Math.max(0, Math.floor((Math.min(top, bottom) - 0.05) * p.height)), y1 = Math.min(p.height, Math.ceil((Math.max(top, bottom) + 0.05) * p.height));
  const height = Math.max(1, y1 - y0);
  return { jpeg: await sharp(p.jpeg).extract({ left: 0, top: y0, width: p.width, height }).jpeg({ quality: 85 }).toBuffer(), tokens: Math.ceil(p.width / 28) * Math.ceil(height / 28) };
}
