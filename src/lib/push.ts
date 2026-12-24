// Web Push (RFC 8030/8291/8292) with plain WebCrypto, no dependencies. Lets a
// visitor ask "tell me when it starts" even without an account or an app.
import { db } from "../db";

const SUBJECT = process.env.PUSH_SUBJECT || "mailto:support@qori.cc";
const enc = new TextEncoder();

export const b64u = (b: ArrayBuffer | Uint8Array): string => Buffer.from(b as Uint8Array).toString("base64url");
export const fromB64u = (s: string): Uint8Array<ArrayBuffer> => new Uint8Array(Buffer.from(s, "base64url"));
const concat = (...parts: Uint8Array[]): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};

const P256 = { name: "ECDH", namedCurve: "P-256" } as const;

async function hkdf(salt: Uint8Array, ikm: ArrayBuffer | Uint8Array, info: Uint8Array, bytes: number): Promise<Uint8Array<ArrayBuffer>> {
  const key = await crypto.subtle.importKey("raw", ikm as BufferSource, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: salt as BufferSource, info: info as BufferSource }, key, bytes * 8));
}

/** Encrypt a payload for one subscription (RFC 8291, aes128gcm). The last two
 * arguments exist only so the RFC test vector can be reproduced. */
export async function encryptPayload(
  payload: Uint8Array, p256dh: string, auth: string,
  salt = crypto.getRandomValues(new Uint8Array(16)), sender?: CryptoKeyPair,
): Promise<Uint8Array<ArrayBuffer>> {
  const uaPublic = fromB64u(p256dh);
  const pair = sender ?? ((await crypto.subtle.generateKey(P256, true, ["deriveBits"])) as CryptoKeyPair);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const uaKey = await crypto.subtle.importKey("raw", uaPublic, P256, false, []);
  const shared = await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, pair.privateKey, 256);
  const ikm = await hkdf(fromB64u(auth), shared, concat(enc.encode("WebPush: info\0"), uaPublic, asPublic), 32);
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, concat(payload, new Uint8Array([2]))));
  return concat(salt, new Uint8Array([0, 0, 16, 0]), new Uint8Array([asPublic.length]), asPublic, sealed);
}

// --- VAPID: our identity towards the push services ------------------------
interface Vapid { publicKey: string; privateJwk: JsonWebKey; }
let vapid: Promise<Vapid> | null = null;

async function loadVapid(): Promise<Vapid> {
  const read = async () => (await db.setting.findUnique({ where: { key: "vapid" } }))?.value as unknown as Vapid | undefined;
  const existing = await read();
  if (existing) return existing;
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const made: Vapid = {
    publicKey: b64u(await crypto.subtle.exportKey("raw", pair.publicKey)),
    privateJwk: await crypto.subtle.exportKey("jwk", pair.privateKey),
  };
  // Two instances may boot at once during a deploy: whoever wrote first wins.
  await db.setting.create({ data: { key: "vapid", value: made as any } }).catch(() => {});
  return (await read()) ?? made;
}
const getVapid = () => (vapid ??= loadVapid().catch((e) => { vapid = null; throw e; }));

export const vapidPublicKey = async () => (await getVapid()).publicKey;

async function vapidHeader(endpoint: string): Promise<string> {
  const v = await getVapid();
  const key = await crypto.subtle.importKey("jwk", v.privateJwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const part = (o: unknown) => b64u(enc.encode(JSON.stringify(o)));
  const unsigned = `${part({ typ: "JWT", alg: "ES256" })}.${part({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: SUBJECT })}`;
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(unsigned));
  return `vapid t=${unsigned}.${b64u(sig)}, k=${v.publicKey}`;
}

// The endpoint comes from the browser, i.e. from the outside: only ever talk to
// the real push services, or this would be a way to make us call any URL.
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /(^|\.)push\.services\.mozilla\.com$/, /(^|\.)push\.apple\.com$/, /(^|\.)notify\.windows\.com$/];
export function isPushEndpoint(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && !u.port && PUSH_HOSTS.some((re) => re.test(u.hostname));
  } catch { return false; }
}

export interface PushMessage {
  title: string;
  body: string;
  url: string; // path on the site
  image?: string | null;
  /** Same tag replaces the previous notification instead of stacking. */
  tag?: string;
}

interface Sub { id: string; endpoint: string; p256dh: string; auth: string; failures: number; }

async function sendOne(sub: Sub, body: Uint8Array, ttlSec: number): Promise<boolean> {
  try {
    const res = await fetch(sub.endpoint, {
      method: "POST",
      headers: {
        authorization: await vapidHeader(sub.endpoint),
        "content-encoding": "aes128gcm", "content-type": "application/octet-stream",
        ttl: String(ttlSec), urgency: "high",
      },
      body: (await encryptPayload(body, sub.p256dh, sub.auth)) as unknown as BodyInit,
      signal: AbortSignal.timeout(10_000),
    });
    if (res.ok) {
      await db.pushSubscription.update({ where: { id: sub.id }, data: { lastOkAt: new Date(), failures: 0 } }).catch(() => {});
      return true;
    }
    // Gone: the user revoked permission or cleared the browser.
    if (res.status === 404 || res.status === 410 || sub.failures >= 7) await db.pushSubscription.delete({ where: { id: sub.id } }).catch(() => {});
    else await db.pushSubscription.update({ where: { id: sub.id }, data: { failures: { increment: 1 } } }).catch(() => {});
    return false;
  } catch (e) {
    console.warn("push: envío fallido:", (e as Error).message);
    return false;
  }
}

/** Notify a set of users, or every subscriber with `"all"`. */
export async function push(to: string[] | "all", msg: PushMessage, ttlSec = 3600): Promise<number> {
  if (to !== "all" && to.length === 0) return 0;
  const subs = await db.pushSubscription.findMany({
    where: to === "all" ? {} : { userId: { in: to } },
    select: { id: true, endpoint: true, p256dh: true, auth: true, failures: true },
  });
  const body = enc.encode(JSON.stringify(msg));
  let ok = 0;
  for (let i = 0; i < subs.length; i += 20) {
    const res = await Promise.all(subs.slice(i, i + 20).map((s) => sendOne(s, body, ttlSec)));
    ok += res.filter(Boolean).length;
  }
  return ok;
}
