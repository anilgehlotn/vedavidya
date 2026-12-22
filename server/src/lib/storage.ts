// All file storage goes through this module. Files live on the server's disk (DATA_DIR/uploads); with cloud storage
// set up (lib/cloud.ts) every file is also kept there, and fetched back when this server doesn't have it. Keys are relative paths like "docs/doc_1/p-0001.jpg".
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Response } from "express";
import { UPLOAD_DIR } from "../db.js";
import { CLOUD, cloudDelete, cloudGet, cloudPut, cloudSize } from "./cloud.js";

export interface Storage {
  /** Store a file under `key`, from a local path (moved) or a buffer. */
  put(key: string, from: string | Buffer): Promise<void>;
  read(key: string): Promise<Buffer>;
  exists(key: string): Promise<boolean>;
  /** Size in bytes, or null if missing. */
  size(key: string): Promise<number | null>;
  /** Delete files (missing ones are ignored). */
  remove(keys: string[]): Promise<void>;
  /** Run `fn` with a local file path for tools that need one (pdftoppm, sharp). */
  withLocalFile<T>(key: string, fn: (localPath: string) => Promise<T>): Promise<T>;
  /** Stream a file to an HTTP response. */
  send(res: Response, key: string, opts?: { contentType?: string; maxAge?: number }): void;
}

const KEY = /^(?!.*\.\.)[A-Za-z0-9_][A-Za-z0-9_./-]{0,250}$/;
export function assertKey(key: string) {
  if (!KEY.test(key) || key.includes("//")) throw new Error(`Bad storage key: ${key}`);
}

const TYPES: Record<string, string> = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".pdf": "application/pdf", ".zip": "application/zip" };

export class LocalDiskStorage implements Storage {
  constructor(private root: string) { fs.mkdirSync(root, { recursive: true }); }
  protected full(key: string) { assertKey(key); return path.join(this.root, key); }
  async put(key: string, from: string | Buffer) {
    const dest = this.full(key);
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    if (typeof from !== "string") return fsp.writeFile(dest, from);
    try { await fsp.rename(from, dest); }
    catch { await fsp.copyFile(from, dest); await fsp.rm(from, { force: true }); } // across disks
  }
  read(key: string) { return fsp.readFile(this.full(key)); }
  async exists(key: string) { try { await fsp.access(this.full(key)); return true; } catch { return false; } }
  async size(key: string) { try { return (await fsp.stat(this.full(key))).size; } catch { return null; } }
  async remove(keys: string[]) {
    const dirs = new Set<string>();
    for (const k of keys) { try { const f = this.full(k); await fsp.rm(f, { force: true }); dirs.add(path.dirname(f)); } catch { /* bad key: nothing to delete */ } }
    // Tidy up folders left empty (rmdir refuses non-empty ones; never above the storage root).
    for (const d of dirs) if (d.startsWith(this.root + path.sep)) await fsp.rmdir(d).catch(() => {});
  }
  async withLocalFile<T>(key: string, fn: (p: string) => Promise<T>) { return fn(this.full(key)); }
  send(res: Response, key: string, opts: { contentType?: string; maxAge?: number } = {}) {
    let full: string;
    try { full = this.full(key); } catch { res.status(404).end(); return; }
    res.setHeader("Cache-Control", `private, max-age=${opts.maxAge ?? 3600}`);
    res.type(opts.contentType ?? TYPES[path.extname(key).toLowerCase()] ?? "application/octet-stream");
    res.sendFile(full, (err) => { if (err && !res.headersSent) res.status(404).end(); });
  }
}

/** The server's disk as a fast cache, with every file kept in cloud storage under files/<key>. */
class CloudBackedStorage extends LocalDiskStorage {
  private fetching = new Map<string, Promise<boolean>>();
  /** An upload counts as saved only once the cloud has it. */
  async put(key: string, from: string | Buffer) {
    await super.put(key, from);
    try { await cloudPut(`files/${key}`, await fs.openAsBlob(this.full(key))); }
    catch (e) { await super.remove([key]); throw e; }
  }
  /** Makes sure the file is on this server's disk; false if it doesn't exist anywhere. */
  private local(key: string): Promise<boolean> {
    const f = this.full(key);
    if (fs.existsSync(f)) return Promise.resolve(true);
    let p = this.fetching.get(key);
    if (!p) {
      p = (async () => { const b = await cloudGet(`files/${key}`); if (!b) return false; const tmp = `${f}.${Math.random().toString(36).slice(2)}`;
        await fsp.mkdir(path.dirname(f), { recursive: true }); await fsp.writeFile(tmp, b); await fsp.rename(tmp, f); return true; })().finally(() => this.fetching.delete(key));
      this.fetching.set(key, p);
    }
    return p;
  }
  async read(key: string) { await this.local(key); return super.read(key); }
  async exists(key: string) { return (await super.exists(key)) || (await cloudSize(`files/${key}`)) !== null; }
  async size(key: string) { return (await super.size(key)) ?? cloudSize(`files/${key}`); }
  async remove(keys: string[]) {
    await super.remove(keys);
    const left = keys.filter((k) => KEY.test(k));
    await Promise.all(Array.from({ length: 6 }, async () => { for (let k = left.pop(); k; k = left.pop()) await cloudDelete(`files/${k}`).catch((e) => console.error(e.message)); }));
  }
  async withLocalFile<T>(key: string, fn: (p: string) => Promise<T>) { await this.local(key); return super.withLocalFile(key, fn); }
  send(res: Response, key: string, opts?: { contentType?: string; maxAge?: number }) {
    let ready: Promise<boolean>;
    try { ready = this.local(key); } catch { res.status(404).end(); return; }
    ready.then(() => super.send(res, key, opts), (e) => { console.error(e.message); if (!res.headersSent) res.status(503).json({ error: "This file couldn't be loaded right now. Please try again." }); });
  }
}

export const storage: Storage = CLOUD ? new CloudBackedStorage(UPLOAD_DIR) : new LocalDiskStorage(UPLOAD_DIR);

/** A fresh private temp directory for processing (deleted by the caller with `cleanTemp`). */
export const makeTemp = () => fsp.mkdtemp(path.join(os.tmpdir(), "vv-"));
export const cleanTemp = (dir: string) => fsp.rm(dir, { recursive: true, force: true });
