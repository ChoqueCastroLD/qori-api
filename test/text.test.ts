import { describe, expect, test } from "bun:test";
import { cleanText, hasForeignLink, isOffensive, maskOffensive } from "../src/lib/chatFilter";
import { clientIp, clientCountry, isCloudflareIp } from "../src/lib/net";
import { clearLimits, limited, isLimited } from "../src/lib/rateLimit";
import { pickMany, randomDigits, randomInt } from "../src/lib/random";

describe("chat filter", () => {
  test("masks insults but leaves normal words alone", () => {
    expect(maskOffensive("eres un pendejo")).toBe("eres un *******");
    expect(maskOffensive("me faltan 3 números, qué nervios")).toBe("me faltan 3 números, qué nervios");
    // substrings of ordinary Spanish words must survive
    for (const ok of ["computadora", "disputa", "reputación", "conchita", "capibara", "dickens", "Vergara", "me falta el 67"]) expect(isOffensive(ok)).toBe(false);
    expect(isOffensive("SuckMyDick Bitch")).toBe(true);
    expect(isOffensive("P3NDEJO")).toBe(true);
  });
  test("blocks foreign links, allows ours", () => {
    expect(hasForeignLink("reclama en http://premio-gratis.xyz/abc")).toBe(true);
    expect(hasForeignLink("entra a bit.ly/xx")).toBe(true);
    expect(hasForeignLink("mira https://qori.cc/sorteos/ps5")).toBe(false);
    expect(hasForeignLink("me faltan 2.5 minutos, vamos!")).toBe(false);
    expect(hasForeignLink("https://qori.cc.evil.com/x")).toBe(true);
  });
  test("strips invisible and direction-override characters", () => {
    expect(cleanText("  Sho\u200bko\u202e  x ")).toBe("Sho ko x");
  });
});

describe("client ip", () => {
  test("only believes CF-Connecting-IP when the peer is Cloudflare", () => {
    expect(isCloudflareIp("104.16.1.1")).toBe(true);
    expect(isCloudflareIp("::ffff:172.70.1.1")).toBe(true);
    expect(isCloudflareIp("75.119.145.29")).toBe(false);
    expect(clientIp({ "x-real-ip": "162.158.1.1", "cf-connecting-ip": "190.12.1.1" })).toBe("190.12.1.1");
    expect(clientIp({ "x-real-ip": "45.1.1.1", "cf-connecting-ip": "1.2.3.4" })).toBe("45.1.1.1");
    expect(clientIp({})).toBe(null);
  });
  test("country", () => {
    expect(clientCountry({ "cf-ipcountry": "pe" })).toBe("PE");
    expect(clientCountry({ "cf-ipcountry": "XX" })).toBe(null);
  });
});

describe("rate limit and randomness", () => {
  test("allows up to max per window", () => {
    clearLimits();
    const l = { max: 3, windowMs: 1000 };
    expect([1, 2, 3, 4].map(() => limited("k", l))).toEqual([false, false, false, true]);
    expect(isLimited("k", l)).toBe(true);
    expect(isLimited("other", l)).toBe(false);
  });
  test("random helpers stay in range and distinct", () => {
    for (let i = 0; i < 500; i++) { const n = randomInt(7); expect(n).toBeGreaterThanOrEqual(0); expect(n).toBeLessThan(7); }
    const picked = pickMany(Array.from({ length: 50 }, (_, i) => i), 50);
    expect(new Set(picked).size).toBe(50);
    expect(randomDigits(6)).toMatch(/^\d{6}$/);
  });
});
