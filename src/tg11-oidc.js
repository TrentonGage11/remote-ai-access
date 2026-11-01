import { createHash, createHmac, randomBytes, timingSafeEqual, verify as verifySignature } from "node:crypto";

const base64url = (value) => Buffer.from(value).toString("base64url");
const decodeJson = (value) => JSON.parse(Buffer.from(String(value), "base64url").toString("utf8"));

export function createPkcePair() {
  const verifier = base64url(randomBytes(32));
  return {
    verifier,
    challenge: createHash("sha256").update(verifier).digest("base64url")
  };
}

export function createOidcState({ secret, returnPath = "/", ttlMs = 10 * 60 * 1000, nowMs = Date.now() } = {}) {
  const stateSecret = String(secret || "");
  if (!stateSecret) throw new Error("OIDC state secret is required");
  const payload = base64url(JSON.stringify({
    nonce: base64url(randomBytes(24)),
    returnPath: String(returnPath || "/"),
    exp: nowMs + Math.max(60_000, Math.min(15 * 60 * 1000, Number(ttlMs) || 10 * 60 * 1000))
  }));
  const signature = createHmac("sha256", stateSecret).update(payload).digest("base64url");
  return { value: `${payload}.${signature}`, payload: decodeJson(payload) };
}

export function verifyOidcState(value, { secret, nowMs = Date.now() } = {}) {
  const [payload, provided, extra] = String(value || "").split(".");
  if (!payload || !provided || extra || !secret) return null;
  const expected = createHmac("sha256", String(secret)).update(payload).digest("base64url");
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const parsed = decodeJson(payload);
    return Number(parsed.exp) > nowMs ? parsed : null;
  } catch {
    return null;
  }
}

export function parseAndVerifyIdToken(token, { issuer, audience, nonce, jwks, nowMs = Date.now() } = {}) {
  const [encodedHeader, encodedPayload, encodedSignature] = String(token || "").split(".");
  if (!encodedHeader || !encodedPayload || !encodedSignature) throw new Error("OIDC ID token is malformed");
  const header = decodeJson(encodedHeader);
  const claims = decodeJson(encodedPayload);
  if (header.alg !== "RS256" || !header.kid) throw new Error("OIDC ID token algorithm is not allowed");
  if (claims.iss !== issuer || (Array.isArray(claims.aud) ? !claims.aud.includes(audience) : claims.aud !== audience)) {
    throw new Error("OIDC ID token issuer or audience is invalid");
  }
  if (claims.nonce !== nonce) throw new Error("OIDC ID token nonce is invalid");
  const nowSeconds = Math.floor(nowMs / 1000);
  if (!Number.isFinite(Number(claims.exp)) || !Number.isFinite(Number(claims.iat)) || Number(claims.exp) <= nowSeconds || Number(claims.iat) > nowSeconds + 120 || (claims.nbf !== undefined && (!Number.isFinite(Number(claims.nbf)) || Number(claims.nbf) > nowSeconds + 120))) {
    throw new Error("OIDC ID token lifetime is invalid");
  }
  const key = (jwks?.keys || []).find((item) => item.kid === header.kid && item.kty === "RSA" && item.n && item.e);
  if (!key) throw new Error("OIDC signing key is unavailable");
  const signed = Buffer.from(`${encodedHeader}.${encodedPayload}`);
  const signature = Buffer.from(encodedSignature, "base64url");
  const publicKey = { key: { kty: "RSA", n: key.n, e: key.e }, format: "jwk" };
  if (!verifySignature("RSA-SHA256", signed, publicKey, signature)) throw new Error("OIDC ID token signature is invalid");
  if (typeof claims.sub !== "string" || claims.sub.length < 1 || claims.sub.length > 256) throw new Error("OIDC ID token subject is invalid");
  return claims;
}

export function createOidcSession({ subject, email = "", secret, ttlMs = 12 * 60 * 60 * 1000, nowMs = Date.now() } = {}) {
  if (!subject || !secret) throw new Error("OIDC session configuration is incomplete");
  const payload = base64url(JSON.stringify({ jti: base64url(randomBytes(24)), sub: String(subject), email: String(email || ""), exp: nowMs + Math.max(60_000, Number(ttlMs) || 0) }));
  return `${payload}.${createHmac("sha256", String(secret)).update(payload).digest("base64url")}`;
}

export function verifyOidcSession(token, { secret, nowMs = Date.now() } = {}) {
  const [payload, provided, extra] = String(token || "").split(".");
  if (!payload || !provided || extra || !secret) return null;
  const expected = createHmac("sha256", String(secret)).update(payload).digest("base64url");
  const a = Buffer.from(provided); const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const value = decodeJson(payload);
    return value?.sub && Number(value.exp) > nowMs ? value : null;
  } catch { return null; }
}
