// Networking helpers: outbound fetch with a deadline, and the real client IP.

/** fetch() that gives up after `ms`. A hung provider must never hang us. */
export function fetchWithTimeout(url: string, init: RequestInit = {}, ms = 8000): Promise<Response> {
  return fetch(url, { ...init, signal: AbortSignal.timeout(ms) });
}

// --- Client IP -------------------------------------------------------------
// Requests arrive as visitor -> Cloudflare -> Traefik -> us. Traefik overwrites
// X-Real-Ip with whoever opened the TCP connection to it, so that header can't
// be forged from outside. CF-Connecting-IP is only believable when that peer is
// a Cloudflare edge; otherwise someone is talking to the origin directly and
// could write whatever they like in it.
// Ranges: https://www.cloudflare.com/ips/
const CF_V4 = [
  "173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22", "141.101.64.0/18",
  "108.162.192.0/18", "190.93.240.0/20", "188.114.96.0/20", "197.234.240.0/22", "198.41.128.0/17",
  "162.158.0.0/15", "104.16.0.0/13", "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22",
].map((cidr) => {
  const [ip, bits] = cidr.split("/");
  const mask = (0xffffffff << (32 - Number(bits))) >>> 0;
  return { net: (v4ToInt(ip)! & mask) >>> 0, mask };
});
const CF_V6_PREFIXES = ["2400:cb00:", "2606:4700:", "2803:f800:", "2405:b500:", "2405:8100:", "2a06:98c", "2c0f:f248:"];

function v4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p) || Number(p) > 255) return null;
    n = n * 256 + Number(p);
  }
  return n >>> 0;
}

export function isCloudflareIp(ip: string): boolean {
  const addr = ip.replace(/^::ffff:/i, "").toLowerCase();
  const v4 = v4ToInt(addr);
  if (v4 !== null) return CF_V4.some((r) => ((v4 & r.mask) >>> 0) === r.net);
  return CF_V6_PREFIXES.some((p) => addr.startsWith(p));
}

type HeaderBag = Headers | Record<string, string | undefined>;
const read = (h: HeaderBag, k: string): string => (h instanceof Headers ? h.get(k) : h[k])?.trim() ?? "";

/** The visitor's IP, or null when it can't be known (local dev, tests). */
export function clientIp(headers: HeaderBag): string | null {
  const peer = read(headers, "x-real-ip") || read(headers, "x-forwarded-for").split(",").pop()?.trim() || "";
  const viaCf = read(headers, "cf-connecting-ip");
  if (viaCf && peer && isCloudflareIp(peer)) return viaCf.slice(0, 64);
  return peer ? peer.slice(0, 64) : null;
}

/** ISO country of the visitor as seen by Cloudflare ("PE"), or null. */
export function clientCountry(headers: HeaderBag): string | null {
  const cc = read(headers, "cf-ipcountry").toUpperCase();
  return /^[A-Z]{2}$/.test(cc) && cc !== "XX" && cc !== "T1" ? cc : null;
}
