/**
 * Security Layer:
 * - Password hashing (crypto.scryptSync + random salt + timingSafeEqual)
 * - HMAC-SHA256 signed HttpOnly session cookies
 * - Role-Based Access Control (super_admin, institution_admin, teacher, student)
 * - In-memory sliding-window rate limiting
 * - Magic-byte image/PDF file signature validation
 * - Security headers & strict path traversal guard
 */

const crypto = require("crypto");
const path = require("path");

const SESSION_COOKIE = "eag_session";
const SESSION_TTL_MS = 1000 * 60 * 60 * 12; // 12 hours

// Secret from environment or deterministic process fallback with warning
const SESSION_SECRET =
  process.env.SESSION_SECRET ||
  crypto.createHash("sha256").update(process.cwd() + "::eag-local-dev-secret").digest("hex");

const ROLES = Object.freeze({
  SUPER_ADMIN: "super_admin",
  ORG_ADMIN: "org_admin",
  INSTITUTION_ADMIN: "institution_admin",
  EXAMINER: "examiner",
  TEACHER: "teacher",
  REVIEWER: "reviewer",
  STUDENT: "student",
});

function isAdminRole(role) {
  return [ROLES.SUPER_ADMIN, ROLES.ORG_ADMIN, ROLES.INSTITUTION_ADMIN].includes(role);
}

function isGraderRole(role) {
  return [ROLES.SUPER_ADMIN, ROLES.ORG_ADMIN, ROLES.INSTITUTION_ADMIN, ROLES.EXAMINER, ROLES.TEACHER, ROLES.REVIEWER].includes(role);
}

function hashPassword(password) {
  if (typeof password !== "string" || password.length < 6) {
    throw new Error("Password must be at least 6 characters");
  }
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(password, salt, 64).toString("hex");
  return `scrypt$${salt}$${derived}`;
}

function verifyPassword(password, storedHash) {
  if (!password || !storedHash || !storedHash.startsWith("scrypt$")) return false;
  const [, salt, hexHash] = storedHash.split("$");
  if (!salt || !hexHash) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(hexHash, "hex");
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

function signSession(payload) {
  const data = {
    ...payload,
    iat: Date.now(),
    exp: Date.now() + SESSION_TTL_MS,
    csrf: crypto.randomBytes(16).toString("hex"),
  };
  const b64 = Buffer.from(JSON.stringify(data)).toString("base64url");
  const sig = crypto.createHmac("sha256", SESSION_SECRET).update(b64).digest("base64url");
  return { token: `${b64}.${sig}`, csrf: data.csrf };
}

function verifySession(token) {
  if (!token || typeof token !== "string" || !token.includes(".")) return null;
  const [b64, sig] = token.split(".");
  const expectedSig = crypto.createHmac("sha256", SESSION_SECRET).update(b64).digest("base64url");
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(b64, "base64url").toString("utf8"));
    if (!parsed.exp || Date.now() > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}

function parseCookies(req) {
  const header = req.headers.cookie || "";
  const out = {};
  header.split(";").forEach((part) => {
    const idx = part.indexOf("=");
    if (idx > 0) {
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      out[k] = decodeURIComponent(v);
    }
  });
  return out;
}

function securityHeaders(req, res, next) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "camera=(self), microphone=()");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self' https://cdn.jsdelivr.net; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self' https://cdn.jsdelivr.net 'unsafe-inline'; worker-src 'self' blob: https://cdn.jsdelivr.net; connect-src 'self' https://cdn.jsdelivr.net; frame-ancestors 'self' https://huggingface.co https://*.hf.space"
  );
  next();
}

// Sliding-window rate limiter with bounded memory cleanup
function createRateLimiter({ windowMs = 60_000, max = 180 } = {}) {
  const hits = new Map();
  return (req, res, next) => {
    const key = req.ip || "local";
    const now = Date.now();
    if (hits.size > 2000) {
      for (const [k, arr] of hits.entries()) {
        if (!arr.length || now - arr[arr.length - 1] >= windowMs) hits.delete(k);
      }
    }
    const record = hits.get(key) || [];
    const recent = record.filter((t) => now - t < windowMs);
    recent.push(now);
    hits.set(key, recent);
    if (recent.length > max) {
      return res.status(429).json({ error: "Too many requests, please slow down." });
    }
    next();
  };
}

function attachSession(req, res, next) {
  const cookies = parseCookies(req);
  const rawToken = cookies[SESSION_COOKIE] || (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  req.user = verifySession(rawToken);
  next();
}

function requireAuth(req, res, next) {
  if (!req.user) {
    return res.status(401).json({ error: "Authentication required" });
  }
  // CSRF protection for cookie-authenticated state-changing requests
  const method = req.method.toUpperCase();
  if (!["GET", "HEAD", "OPTIONS"].includes(method)) {
    const csrfHeader = req.headers["x-csrf-token"];
    if (!csrfHeader || csrfHeader !== req.user.csrf) {
      return res.status(403).json({ error: "Invalid or missing CSRF token" });
    }
  }
  next();
}

function requireRoles(...allowedRoles) {
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: "Authentication required" });
    if (!allowedRoles.includes(req.user.role)) {
      return res.status(403).json({ error: "Insufficient permissions for this action" });
    }
    next();
  };
}

// Verify uploaded file magic bytes (PNG, JPEG, WebP, PDF)
function verifyUploadMagicBytes(buffer, filename = "") {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) {
    return { valid: false, reason: "Empty or truncated file" };
  }
  const b0 = buffer[0], b1 = buffer[1], b2 = buffer[2], b3 = buffer[3];

  const isPng = b0 === 0x89 && b1 === 0x50 && b2 === 0x4e && b3 === 0x47;
  const isJpeg = b0 === 0xff && b1 === 0xd8 && b2 === 0xff;
  const isWebp =
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP";
  const isPdf = buffer.subarray(0, 4).toString("ascii") === "%PDF";

  if (isPng || isJpeg || isWebp || isPdf) {
    return { valid: true, kind: isPdf ? "pdf" : "image" };
  }
  return {
    valid: false,
    reason: `Unsupported or spoofed file signature for "${path.basename(filename || "upload")}"`,
  };
}

function safeResolveUnder(baseDir, userPath) {
  const resolved = path.resolve(baseDir, path.basename(String(userPath || "")));
  if (!resolved.startsWith(path.resolve(baseDir))) {
    throw new Error("Path traversal blocked");
  }
  return resolved;
}

module.exports = {
  SESSION_COOKIE,
  SESSION_TTL_MS,
  ROLES,
  isAdminRole,
  isGraderRole,
  hashPassword,
  verifyPassword,
  signSession,
  verifySession,
  securityHeaders,
  createRateLimiter,
  attachSession,
  requireAuth,
  requireRoles,
  verifyUploadMagicBytes,
  safeResolveUnder,
};
