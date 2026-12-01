// Password hashing with Node's built-in scrypt. It runs on libuv's worker threads, so 500 students signing in at
// once don't freeze the server (bcryptjs, used before, ran on the main thread: ~70 ms of blocked server per login).
// Older bcrypt hashes still verify; they are upgraded to scrypt the next time that user signs in.
import crypto from "node:crypto";
import { promisify } from "node:util";
import bcrypt from "bcryptjs";

const scrypt = promisify(crypto.scrypt) as (pw: crypto.BinaryLike, salt: crypto.BinaryLike, keylen: number, opts: crypto.ScryptOptions) => Promise<Buffer>;
// N = 2^14, r = 8, p = 1: the OWASP minimum for scrypt; about 16 MB and a few tens of ms per hash, off the main thread.
const N = 16384, R = 8, P = 1, KEYLEN = 32;
const opts = (n: number, r: number, p: number) => ({ N: n, r, p, maxmem: 128 * n * r * p * 2 });

/** A new hash, stored as scrypt$N$r$p$salt$hash (base64). */
export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt, KEYLEN, opts(N, R, P));
  return `scrypt$${N}$${R}$${P}$${salt.toString("base64")}$${key.toString("base64")}`;
}

/** Checks a password. `upgrade` is true when the stored hash is an older kind and should be replaced. */
export async function verifyPassword(password: string, stored: string | null | undefined): Promise<{ ok: boolean; upgrade: boolean }> {
  if (!stored) { await hashPassword(password); return { ok: false, upgrade: false }; } // same cost as a real check
  if (stored.startsWith("scrypt$")) {
    const [, n, r, p, salt, hash] = stored.split("$");
    const want = Buffer.from(hash, "base64");
    const got = await scrypt(password, Buffer.from(salt, "base64"), want.length, opts(Number(n), Number(r), Number(p)));
    const ok = got.length === want.length && crypto.timingSafeEqual(got, want);
    return { ok, upgrade: ok && Number(n) < N };
  }
  const ok = await bcrypt.compare(password, stored);
  return { ok, upgrade: ok };
}
