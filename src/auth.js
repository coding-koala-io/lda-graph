import {createHash, createHmac, timingSafeEqual} from 'node:crypto';

// HMAC and Sync content data document the header and the signed request fields.
export function hmacCredentials(authorization) {
  const match = /^epi-hmac\s+([^\s:]+):(\d+):([^\s:]+):([A-Za-z0-9+/]{43}=)$/i.exec(authorization ?? '');
  if (!match) return null;
  const [, appKey, timestamp, nonce, signature] = match;
  return {appKey, timestamp, nonce, signature: Buffer.from(signature, 'base64')};
}

const HMAC_WINDOW_MS = 300_000;

export function hmacTimestampValid(timestamp, now = Date.now()) {
  const rawTime = Number(timestamp);
  const timeMs = rawTime < 1e12 ? rawTime * 1000 : rawTime;
  return Number.isFinite(timeMs) && Math.abs(now - timeMs) <= HMAC_WINDOW_MS ? timeMs : null;
}

export function verifyHmac({appKey, timestamp, nonce, signature}, secret, method, target, bytes, {now = Date.now(), seenNonces} = {}) {
  const key = Buffer.from(secret, 'base64');
  if (!key.length) return false;
  const timeMs = hmacTimestampValid(timestamp, now);
  if (timeMs == null) return false;
  const digest = createHash('md5').update(bytes).digest('base64');
  const expected = createHmac('sha256', key).update(appKey + method + target + timestamp + nonce + digest).digest();
  if (!timingSafeEqual(expected, signature)) return false;
  if (seenNonces) {
    if (seenNonces.size >= 4096) {
      for (const [k, expiresAt] of seenNonces) if (expiresAt <= now) seenNonces.delete(k);
      while (seenNonces.size >= 65536) seenNonces.delete(seenNonces.keys().next().value);
    }
    const replayKey = `${appKey}:${nonce}`;
    const existingExpiry = seenNonces.get(replayKey);
    if (existingExpiry != null && existingExpiry > now) return false;
    seenNonces.set(replayKey, timeMs + HMAC_WINDOW_MS);
  }
  return true;
}

/** Decode CMS preview JWTs; secret is Base64 only for HMAC, never for Basic. */
export function verifyPreviewToken(token, {secret = '', appKey = ''} = {}) {
  try {
    const parts = token.split('.');
    if (parts.length !== 3 || !parts.every(p => /^[a-zA-Z0-9_-]+$/.test(p))) return null;
    const [encodedHeader, encodedPayload, encodedSignature] = parts;
    const header = JSON.parse(Buffer.from(encodedHeader, 'base64url').toString('utf8'));
    const claims = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8'));
    if (header?.alg !== 'HS256' || !claims || typeof claims !== 'object' || Array.isArray(claims)) return null;
    if (claims.iss !== 'graph' || !(Array.isArray(claims.aud) ? claims.aud.includes('graph') : claims.aud === 'graph')) return null;
    if (appKey && claims.appKey !== appKey) return null;
    if (secret) {
      const expected = createHmac('sha256', Buffer.from(secret, 'base64')).update(`${encodedHeader}.${encodedPayload}`).digest();
      const signature = Buffer.from(encodedSignature, 'base64url');
      if (expected.length !== signature.length || !timingSafeEqual(expected, signature)) return null;
    }
    const roles = claims.role == null ? [] : Array.isArray(claims.role) ? claims.role : [claims.role];
    if (roles.some(role => typeof role !== 'string') || (claims.sub != null && typeof claims.sub !== 'string')) return null;
    // Preview tokens are accepted after expiry (the CMS does not check token lifetime). Preserve that behaviour.
    return {kind: 'preview', username: claims.sub ?? '', roles, expired: typeof claims.exp === 'number' && claims.exp * 1000 < Date.now()};
  } catch { return null; }
}
