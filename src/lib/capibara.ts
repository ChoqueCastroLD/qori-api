// Capibara Traductor, our sister site: signing in with its account, and what
// its subscribers look like there. It only answers to the apps it knows, so
// without CAPIBARA_SSO_SECRET everything here is off.
import { cleanText } from "./chatFilter";
import { fetchWithTimeout } from "./net";

export const CAPIBARA = "capibara"; // OAuthAccount.provider
const HOME = (process.env.CAPIBARA_URL || "https://capibaratraductor.com").replace(/\/$/, "");
const CALLBACK = `${process.env.WEB_ORIGIN || "http://localhost:4321"}/api/auth/capibara/callback`;

export const capibaraOn = (): boolean => !!process.env.CAPIBARA_SSO_SECRET;

/** Ask Capibara, server to server. Throws if it can't be reached or says no. */
export async function askCapibara<T>(path: string, body: object, ms = 8000): Promise<T> {
  const res = await fetchWithTimeout(`${HOME}/api/sso/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-sso-secret": process.env.CAPIBARA_SSO_SECRET ?? "" },
    body: JSON.stringify(body),
    redirect: "error", // the secret goes to Capibara and nowhere else
  }, ms);
  const json = await res.json().catch(() => null) as { status?: boolean; message?: string; data?: T } | null;
  if (!json?.status || !json.data) throw new Error(`capibara ${path}: ${json?.message ?? res.status}`);
  return json.data;
}

/** The address they come back to. Capibara compares it again when we exchange the code. */
const backWith = (state: string) => `${CALLBACK}?state=${state}`;
/** Where somebody says yes to coming in with their Capibara account. */
export const consentUrl = (state: string): string => `${HOME}/sso/authorize?redirect=${encodeURIComponent(backWith(state))}`;

export interface CapibaraUser {
  id: string; name: string;
  /** Their name in the addresses of Capibara. */
  handle: string;
  email: string;
  /** Somebody opened a link or typed a code sent to that address. */
  verified: boolean;
  avatarUrl: string | null;
}
/** Only pictures kept by Capibara itself. */
export const capibaraPhoto = (url: unknown): string | null => (typeof url === "string" && url.length < 400 && /^https:\/\/(?:r2|files)\.capibaratraductor\.com\/[\w./-]+$/.test(url) && !url.includes("..") ? url : null);

/** Who just said yes. The code is good for one try. */
export async function capibaraUser(code: string, state: string): Promise<CapibaraUser> {
  const { user: u } = await askCapibara<{ user?: Record<string, unknown> }>("exchange", { code, redirect: backWith(state) });
  const email = typeof u?.email === "string" ? u.email.trim().toLowerCase() : "", handle = typeof u?.slug === "string" ? u.slug : "";
  if (!u || !Number.isSafeInteger(u.id) || (u.id as number) <= 0 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error("capibara exchange: unexpected answer");
  return { id: String(u.id), name: cleanText(String(u.username ?? "")).slice(0, 40), handle: handle.slice(0, 256), email, verified: u.emailVerified === true, avatarUrl: capibaraPhoto(u.imageUrl) };
}
