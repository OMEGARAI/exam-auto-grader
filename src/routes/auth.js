const express = require("express");
const { getDb, writeAuditLog, getOrgSubscriptionStatus } = require("../db");
const {
  SESSION_COOKIE,
  SESSION_TTL_MS,
  ROLES,
  isAdminRole,
  hashPassword,
  verifyPassword,
  signSession,
  requireAuth,
  requireRoles,
} = require("../security");

const router = express.Router();

function getCookieOpts(req) {
  const isHttps = Boolean(req.secure || req.headers["x-forwarded-proto"] === "https");
  return {
    httpOnly: true,
    secure: isHttps,
    sameSite: isHttps ? "none" : "lax",
    maxAge: SESSION_TTL_MS,
    path: "/",
  };
}

function buildSessionUser(user, orgName) {
  return {
    id: user.id,
    username: user.username,
    fullName: user.full_name,
    email: user.email,
    role: user.role,
    organizationId: user.organization_id || "org-default",
    organizationName: orgName || "Organization",
    institutionId: user.institution_id,
    departmentId: user.department_id,
  };
}

router.post("/login", (req, res) => {
  const { username, password } = req.body || {};
  if (typeof username !== "string" || typeof password !== "string" || !username.trim() || !password) {
    return res.status(400).json({ error: "Username and password are required" });
  }

  const db = getDb();
  const user = db
    .prepare(
      `SELECT u.*, o.name AS org_name
       FROM users u
       LEFT JOIN organizations o ON o.id = u.organization_id
       WHERE u.username = ?`
    )
    .get(username.trim());

  if (!user || !user.active || !verifyPassword(password, user.password_hash)) {
    writeAuditLog(db, {
      username: username.trim(),
      organizationId: user?.organization_id || "org-default",
      action: "LOGIN_FAILED",
      resource: "auth",
      ip: req.ip,
    });
    return res.status(401).json({ error: "Invalid username or password" });
  }

  const sessionUser = buildSessionUser(user, user.org_name);
  const { token, csrf } = signSession(sessionUser);

  res.cookie(SESSION_COOKIE, token, getCookieOpts(req));

  writeAuditLog(db, {
    userId: user.id,
    username: user.username,
    organizationId: sessionUser.organizationId,
    action: "LOGIN_SUCCESS",
    resource: "auth",
    ip: req.ip,
  });

  res.json({ user: sessionUser, csrfToken: csrf });
});

// Self-service Organization + Org Admin registration (isolated tenant)
router.post("/register", (req, res) => {
  const { organizationName, fullName, username, email, password } = req.body || {};
  if (
    typeof organizationName !== "string" || !organizationName.trim() ||
    typeof fullName !== "string" || !fullName.trim() ||
    typeof username !== "string" || username.trim().length < 3 ||
    typeof password !== "string" || password.length < 6
  ) {
    return res.status(400).json({ error: "organizationName, fullName, username (>=3 chars), and password (>=6 chars) are required" });
  }

  const db = getDb();
  const orgId = "org-" + Date.now() + "-" + Math.random().toString(36).slice(2, 6);
  const userId = "usr-" + Date.now() + "-" + Math.random().toString(36).slice(2, 6);
  const slug =
    organizationName
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/(^-|-$)/g, "") +
    "-" +
    Date.now().toString().slice(-4);
  const now = new Date().toISOString();

  db.exec("BEGIN;");
  try {
    db.prepare(
      "INSERT INTO organizations (id, name, slug, plan_id, settings_json, active, created_at) VALUES (?, ?, ?, 'plan-free', '{}', 1, ?)"
    ).run(orgId, organizationName.trim(), slug, now);

    db.prepare(
      `INSERT INTO users (id, username, full_name, email, role, institution_id, department_id, organization_id, password_hash, active, created_at)
       VALUES (?, ?, ?, ?, ?, 'inst-default', 'dept-sci', ?, ?, 1, ?)`
    ).run(userId, username.trim(), fullName.trim(), email || "", ROLES.ORG_ADMIN, orgId, hashPassword(password), now);

    db.prepare("INSERT INTO memberships (id, user_id, organization_id, role, created_at) VALUES (?, ?, ?, ?, ?)").run(
      `mem-${userId}`,
      userId,
      orgId,
      ROLES.ORG_ADMIN,
      now
    );

    writeAuditLog(db, {
      userId,
      username: username.trim(),
      organizationId: orgId,
      action: "ORG_REGISTER",
      resource: `organization:${orgId}`,
      details: { organizationName: organizationName.trim() },
      ip: req.ip,
    });
    db.exec("COMMIT;");
  } catch (err) {
    db.exec("ROLLBACK;");
    if (String(err.message).includes("UNIQUE")) {
      return res.status(409).json({ error: "Username already exists" });
    }
    throw err;
  }

  const sessionUser = buildSessionUser(
    { id: userId, username: username.trim(), full_name: fullName.trim(), email: email || "", role: ROLES.ORG_ADMIN, organization_id: orgId },
    organizationName.trim()
  );
  const { token, csrf } = signSession(sessionUser);
  res.cookie(SESSION_COOKIE, token, getCookieOpts(req));
  res.status(201).json({ user: sessionUser, csrfToken: csrf });
});

router.post("/logout", (req, res) => {
  const db = getDb();
  if (req.user) {
    writeAuditLog(db, {
      userId: req.user.id,
      username: req.user.username,
      organizationId: req.user.organizationId || "org-default",
      action: "LOGOUT",
      resource: "auth",
      ip: req.ip,
    });
  }
  const isHttps = Boolean(req.secure || req.headers["x-forwarded-proto"] === "https");
  res.clearCookie(SESSION_COOKIE, { path: "/", secure: isHttps, sameSite: isHttps ? "none" : "lax" });
  res.json({ ok: true });
});

router.get("/me", (req, res) => {
  if (!req.user) {
    return res.status(401).json({ error: "Not authenticated" });
  }
  const { csrf, exp, iat, ...user } = req.user;
  res.json({ user, csrfToken: csrf });
});

// Tenant-isolated User & Role management
router.get("/users", requireAuth, requireRoles(ROLES.SUPER_ADMIN, ROLES.ORG_ADMIN, ROLES.INSTITUTION_ADMIN), (req, res) => {
  const db = getDb();
  const users =
    req.user.role === ROLES.SUPER_ADMIN
      ? db.prepare("SELECT id, username, full_name, email, role, organization_id, active, created_at FROM users ORDER BY created_at DESC").all()
      : db
          .prepare("SELECT id, username, full_name, email, role, organization_id, active, created_at FROM users WHERE organization_id = ? ORDER BY created_at DESC")
          .all(req.user.organizationId || "org-default");
  res.json(users);
});

router.post("/users", requireAuth, requireRoles(ROLES.SUPER_ADMIN, ROLES.ORG_ADMIN, ROLES.INSTITUTION_ADMIN), (req, res) => {
  const { username, fullName, email, role, password } = req.body || {};
  if (!username || !fullName || !password || !Object.values(ROLES).includes(role)) {
    return res.status(400).json({ error: "Valid username, fullName, password (min 6 chars), and role are required" });
  }
  if (req.user.role !== ROLES.SUPER_ADMIN && role === ROLES.SUPER_ADMIN) {
    return res.status(403).json({ error: "Cannot create Super Admin accounts" });
  }

  const db = getDb();
  const orgId = req.user.organizationId || "org-default";
  const id = "usr-" + Date.now() + "-" + Math.random().toString(36).slice(2, 6);
  const now = new Date().toISOString();
  try {
    db.prepare(
      `INSERT INTO users (id, username, full_name, email, role, institution_id, department_id, organization_id, password_hash, active, created_at)
       VALUES (?, ?, ?, ?, ?, 'inst-default', 'dept-sci', ?, ?, 1, ?)`
    ).run(id, username.trim(), fullName.trim(), email || "", role, orgId, hashPassword(password), now);

    db.prepare("INSERT OR IGNORE INTO memberships (id, user_id, organization_id, role, created_at) VALUES (?, ?, ?, ?, ?)").run(
      `mem-${id}`,
      id,
      orgId,
      role,
      now
    );

    writeAuditLog(db, {
      userId: req.user.id,
      username: req.user.username,
      organizationId: orgId,
      action: "USER_CREATE",
      resource: `user:${id}`,
      details: { username: username.trim(), role },
      ip: req.ip,
    });
    res.status(201).json({ id, username: username.trim(), fullName: fullName.trim(), role, organizationId: orgId });
  } catch (err) {
    if (String(err.message).includes("UNIQUE")) {
      return res.status(409).json({ error: "Username already exists" });
    }
    throw err;
  }
});

// Organization Settings & Subscription Usage
router.get("/organization", requireAuth, (req, res) => {
  const db = getDb();
  const status = getOrgSubscriptionStatus(db, req.user.organizationId || "org-default");
  const plans = db.prepare("SELECT * FROM subscription_plans ORDER BY price_monthly ASC").all();
  res.json({ ...status, availablePlans: plans });
});

router.post("/organization", requireAuth, requireRoles(ROLES.SUPER_ADMIN, ROLES.ORG_ADMIN, ROLES.INSTITUTION_ADMIN), (req, res) => {
  const { name, planId } = req.body || {};
  const db = getDb();
  const orgId = req.user.organizationId || "org-default";
  if (name && typeof name === "string") {
    db.prepare("UPDATE organizations SET name = ? WHERE id = ?").run(name.trim(), orgId);
  }
  if (planId && db.prepare("SELECT id FROM subscription_plans WHERE id = ?").get(planId)) {
    db.prepare("UPDATE organizations SET plan_id = ? WHERE id = ?").run(planId, orgId);
  }
  writeAuditLog(db, {
    userId: req.user.id,
    username: req.user.username,
    organizationId: orgId,
    action: "ORG_UPDATE",
    resource: `organization:${orgId}`,
    details: { name, planId },
    ip: req.ip,
  });
  res.json(getOrgSubscriptionStatus(db, orgId));
});

// Safe server-side AI & System Settings (never exposes stored secrets back to client)
router.get("/settings", requireAuth, (req, res) => {
  if (!isAdminRole(req.user.role) && ![ROLES.TEACHER, ROLES.EXAMINER].includes(req.user.role)) {
    return res.status(403).json({ error: "Insufficient permissions" });
  }
  const db = getDb();
  const rows = db.prepare("SELECT key, value FROM app_settings").all();
  const map = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  res.json({
    aiEnabled: map.ai_enabled === "true",
    aiProvider: map.ai_provider || (process.env.GROQ_API_KEY ? "groq" : "none"),
    aiModel: map.ai_model || process.env.GROQ_MODEL || "openai/gpt-oss-120b",
    hasApiKey: Boolean(map.ai_api_key_set === "true" || process.env.GROQ_API_KEY || process.env.OPENAI_API_KEY),
  });
});

router.post("/settings", requireAuth, requireRoles(ROLES.SUPER_ADMIN, ROLES.ORG_ADMIN, ROLES.INSTITUTION_ADMIN), (req, res) => {
  const { aiEnabled, aiProvider, aiModel, aiApiKey } = req.body || {};
  const db = getDb();
  const now = new Date().toISOString();
  const upsert = db.prepare("INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)");

  upsert.run("ai_enabled", String(Boolean(aiEnabled)), now);
  upsert.run("ai_provider", String(aiProvider || "none").slice(0, 40), now);
  upsert.run("ai_model", String(aiModel || "").slice(0, 80), now);
  if (typeof aiApiKey === "string" && aiApiKey.trim()) {
    upsert.run("ai_api_key", aiApiKey.trim(), now);
    upsert.run("ai_api_key_set", "true", now);
  }

  writeAuditLog(db, {
    userId: req.user.id,
    username: req.user.username,
    organizationId: req.user.organizationId || "org-default",
    action: "SETTINGS_UPDATE",
    resource: "app_settings",
    details: { aiEnabled: Boolean(aiEnabled), aiProvider },
    ip: req.ip,
  });
  res.json({ ok: true });
});

module.exports = router;
