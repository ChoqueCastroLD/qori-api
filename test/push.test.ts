import { expect, test } from "bun:test";
import { b64u, encryptPayload, fromB64u, isPushEndpoint } from "../src/lib/push";

// RFC 8291, Appendix A: a complete worked example of the encryption.
test("payload encryption matches the RFC 8291 test vector", async () => {
  const asPublic = "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8";
  const raw = fromB64u(asPublic);
  const jwk = { kty: "EC", crv: "P-256", x: b64u(raw.slice(1, 33)), y: b64u(raw.slice(33)), d: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw" };
  const alg = { name: "ECDH", namedCurve: "P-256" };
  const sender = {
    privateKey: await crypto.subtle.importKey("jwk", jwk, alg, true, ["deriveBits"]),
    publicKey: await crypto.subtle.importKey("raw", raw, alg, true, []),
  } as CryptoKeyPair;
  const body = await encryptPayload(
    new TextEncoder().encode("When I grow up, I want to be a watermelon"),
    "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
    "BTBZMqHH6r4Tts7J_aSIgg", fromB64u("DGv6ra1nlYgDCS1FRnbzlw"), sender,
  );
  expect(b64u(body)).toBe("DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN");
});

test("only real push services are accepted as endpoints", () => {
  expect(isPushEndpoint("https://fcm.googleapis.com/fcm/send/abc")).toBe(true);
  expect(isPushEndpoint("https://updates.push.services.mozilla.com/wpush/v2/abc")).toBe(true);
  expect(isPushEndpoint("https://web.push.apple.com/abc")).toBe(true);
  for (const bad of ["http://fcm.googleapis.com/x", "https://fcm.googleapis.com.evil.com/x", "https://10.0.1.34:3000/api", "https://localhost/x", "file:///etc/passwd", "nope"]) expect(isPushEndpoint(bad)).toBe(false);
});
