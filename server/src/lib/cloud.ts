// A copy of the data in S3-compatible cloud storage (Backblaze B2, Cloudflare R2, Supabase...), for servers without a
// disk of their own (Render's Free plan throws its files away whenever it sleeps, restarts or is updated).
// Switched on by setting all four of CLOUD_ENDPOINT, CLOUD_BUCKET, CLOUD_KEY_ID and CLOUD_SECRET_KEY.
import { AwsClient } from "aws4fetch";

const env = (k: string) => (process.env[k] ?? "").trim();
const raw = env("CLOUD_ENDPOINT").replace(/\/+$/, "");
const ENDPOINT = raw && !/^https?:\/\//.test(raw) ? `https://${raw}` : raw;
const BUCKET = env("CLOUD_BUCKET"), KEY_ID = env("CLOUD_KEY_ID"), SECRET = env("CLOUD_SECRET_KEY");
const given = [ENDPOINT, BUCKET, KEY_ID, SECRET].filter(Boolean).length;
export const CLOUD = given === 4;
/** Half-filled settings are a mistake worth stopping for: the owner believes data is being kept when it isn't. */
export const CLOUD_PROBLEM = given > 0 && given < 4
  ? `Cloud storage is only partly set up. Missing: ${[["CLOUD_ENDPOINT", ENDPOINT], ["CLOUD_BUCKET", BUCKET], ["CLOUD_KEY_ID", KEY_ID], ["CLOUD_SECRET_KEY", SECRET]].filter(([, v]) => !v).map(([k]) => k).join(", ")}.` : null;
// The region is part of the signature: "s3.us-west-004.backblazeb2.com" → us-west-004; R2 uses "auto".
const region = env("CLOUD_REGION") || /\/\/s3[.-]([a-z0-9-]+)\./.exec(ENDPOINT)?.[1] || "auto";
const aws = CLOUD ? new AwsClient({ accessKeyId: KEY_ID, secretAccessKey: SECRET, service: "s3", region }) : null;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** One request, retried on network errors, 429 and 5xx. Returns the response for 2xx and 404; throws otherwise. */
async function call(method: string, key: string, body?: Blob): Promise<Response> {
  const url = `${ENDPOINT}/${BUCKET}/${key.split("/").map(encodeURIComponent).join("/")}`;
  let last = "";
  for (let i = 0; i < 4; i++) {
    if (i) await sleep(400 * 3 ** (i - 1));
    try {
      const signed = await aws!.sign(url, { method, headers: body ? { "Content-Type": "application/octet-stream" } : {} });
      const r = await fetch(signed.url, { method, headers: signed.headers, body, signal: AbortSignal.timeout(180_000) });
      if (r.ok || r.status === 404) return r;
      last = `${r.status} ${(await r.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 200)}`;
      if (r.status < 500 && r.status !== 429 && r.status !== 408) break; // wrong key, no such bucket...: trying again won't help
    } catch (e) { last = String((e as Error).cause ?? (e as Error).message); }
  }
  throw new Error(`Cloud storage ${method} ${key} failed: ${last}`);
}
const drop = (r: Response) => r.body?.cancel().catch(() => {});

export const cloudPut = async (key: string, body: Blob | Buffer | string) => {
  const r = await call("PUT", key, body instanceof Blob ? body : new Blob([body as BlobPart]));
  await drop(r);
  if (r.status === 404) throw new Error(`Cloud storage: bucket "${BUCKET}" was not found.`);
};
export const cloudGet = async (key: string): Promise<Buffer | null> => { const r = await call("GET", key); if (r.status === 404) { await drop(r); return null; } return Buffer.from(await r.arrayBuffer()); };
export const cloudSize = async (key: string): Promise<number | null> => { const r = await call("HEAD", key); return r.status === 404 ? null : Number(r.headers.get("content-length") ?? 0); };
export const cloudDelete = async (key: string) => { await drop(await call("DELETE", key)); };

/** Where the newest database copy is. Two slots are used in turn, so a copy cut off half-way never replaces a good one. */
export interface Head { slot: "a" | "b"; sha256: string; size: number; at: string; prev?: { slot: "a" | "b"; sha256: string; at: string } }
export const HEAD_KEY = "db/head.json", OWNER_KEY = "db/owner.json";
export const slotKey = (s: "a" | "b") => `db/${s}.db.gz`;
