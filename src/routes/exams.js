const express = require("express");
const multer = require("multer");
const { getDb, writeAuditLog } = require("../db");
const { ROLES, requireAuth, requireRoles, verifyUploadMagicBytes } = require("../security");
const { extractAnswerKeyFromFile } = require("../keyExtractor");
const { getGroqConfig, verifyAnswerKeyLocally } = require("../groqService");

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });

function safeJsonParse(raw, fallback) {
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function getOrgId(req) {
  return req.user?.organizationId || "org-default";
}

async function loadExamsWithQuestions(db, user) {
  const orgId = user.organizationId || "org-default";
  let exams;
  if (user.role === ROLES.SUPER_ADMIN && !user.organizationId) {
    exams = await db.all(
      `SELECT e.*, s.name AS subject_name, s.code AS subject_code
       FROM examinations e
       LEFT JOIN subjects s ON s.id = e.subject_id
       ORDER BY e.updated_at DESC`
    );
  } else {
    exams = await db.all(
      `SELECT e.*, s.name AS subject_name, s.code AS subject_code
       FROM examinations e
       LEFT JOIN subjects s ON s.id = e.subject_id
       WHERE e.organization_id = ?
       ORDER BY e.updated_at DESC`,
      orgId
    );
  }

  const out = [];
  for (const e of exams) {
    const qRows = await db.all(
      "SELECT q_num AS q, q_type AS type, section, expected_answer AS answer, points, keywords, rubric_json, partial_credit FROM questions WHERE exam_id = ? ORDER BY q_num ASC",
      e.id
    );
    out.push({
      id: e.id,
      organizationId: e.organization_id,
      name: e.name,
      status: e.status || "published",
      subjectId: e.subject_id,
      subjectName: e.subject_name || "General",
      classId: e.class_id,
      omrTemplateId: e.omr_template_id || "std-omr-20",
      passThreshold: e.pass_threshold,
      negativeMarking: e.negative_marking,
      unansweredMarks: e.unanswered_marks ?? 0,
      autoFinalizeUncertain: Boolean(e.auto_finalize_uncertain),
      matchMode: e.match_mode || "fuzzy",
      examDate: e.exam_date,
      createdBy: e.created_by,
      updatedAt: e.updated_at,
      questions: qRows.map((q) => ({
        q: q.q,
        type: q.type,
        section: q.section || "General",
        answer: q.answer,
        points: q.points,
        keywords: q.keywords || "",
        partialCredit: Boolean(q.partial_credit),
        rubric: safeJsonParse(q.rubric_json, []),
      })),
    });
  }
  return out;
}

function validateQuestions(questions) {
  if (!Array.isArray(questions) || questions.length === 0 || questions.length > 250) {
    return "questions must be a non-empty array (max 250)";
  }
  const seen = new Set();
  for (const q of questions) {
    const num = Number(q.q);
    if (!Number.isInteger(num) || num < 1 || num > 500) return `Invalid question number: ${q.q}`;
    if (seen.has(num)) return `Duplicate question number: ${num}`;
    seen.add(num);
    if (!["mcq", "short", "descriptive"].includes(q.type || "mcq")) {
      return `Invalid question type for Q${num}`;
    }
    const pts = Number(q.points);
    if (!Number.isFinite(pts) || pts <= 0 || pts > 100) return `Invalid points for Q${num}`;
    if (typeof q.answer !== "string" || !q.answer.trim()) {
      return `Expected answer required for Q${num} — confirm or fill uncertain answers before publishing`;
    }
  }
  return null;
}

// Groq Integration Status (never exposes secret API key)
router.get("/groq/status", requireAuth, (req, res) => {
  const cfg = getGroqConfig();
  res.json({ configured: cfg.configured, model: cfg.model });
});

// Answer Key Intelligence: Upload PDF / JPG / PNG -> OCR + Optional Groq Extraction
router.post(
  "/keys/extract",
  requireAuth,
  requireRoles(ROLES.SUPER_ADMIN, ROLES.ORG_ADMIN, ROLES.INSTITUTION_ADMIN, ROLES.EXAMINER, ROLES.TEACHER),
  upload.single("file"),
  async (req, res, next) => {
    try {
      if (!req.file) return res.status(400).json({ error: "No answer key file uploaded" });
      const sig = verifyUploadMagicBytes(req.file.buffer, req.file.originalname);
      if (!sig.valid) return res.status(400).json({ error: sig.reason });

      const useGroq = req.body.useGroq !== "false";
      const expectedTotal = Number(req.body.expectedTotal) || 0;
      const allowedOptions = req.body.allowedOptions ? String(req.body.allowedOptions).split(",").map((s) => s.trim()) : undefined;

      const extracted = await extractAnswerKeyFromFile(req.file.buffer, req.file.originalname, {
        useGroq,
        expectedTotal,
        allowedOptions,
      });

      await writeAuditLog(getDb(), {
        userId: req.user.id,
        username: req.user.username,
        organizationId: getOrgId(req),
        action: "ANSWER_KEY_EXTRACT",
        resource: req.file.originalname,
        details: { totalQuestions: extracted.totalQuestions, uncertainCount: extracted.uncertainCount, aiAssisted: extracted.aiAssisted },
        ip: req.ip,
      });

      res.json({ ok: true, ...extracted });
    } catch (err) {
      next(err);
    }
  }
);

// Verify Extracted / Edited Answer Key before publishing
router.post(
  "/keys/verify",
  requireAuth,
  requireRoles(ROLES.SUPER_ADMIN, ROLES.ORG_ADMIN, ROLES.INSTITUTION_ADMIN, ROLES.EXAMINER, ROLES.TEACHER),
  (req, res) => {
    const { questions, expectedTotal, allowedOptions } = req.body || {};
    if (!Array.isArray(questions)) return res.status(400).json({ error: "questions[] required" });
    const report = verifyAnswerKeyLocally(questions, { expectedTotal, allowedOptions });
    res.json(report);
  }
);

// Answer Keys / Examinations API (Tenant-Isolated)
router.get("/keys", requireAuth, async (req, res) => {
  const db = getDb();
  res.json(await loadExamsWithQuestions(db, req.user));
});

router.post(
  "/keys",
  requireAuth,
  requireRoles(ROLES.SUPER_ADMIN, ROLES.ORG_ADMIN, ROLES.INSTITUTION_ADMIN, ROLES.EXAMINER, ROLES.TEACHER),
  async (req, res) => {
    const {
      id,
      name,
      questions,
      passThreshold,
      negativeMarking,
      unansweredMarks,
      autoFinalizeUncertain,
      matchMode,
      subjectId,
      omrTemplateId,
      examDate,
      status,
    } = req.body || {};

    if (typeof name !== "string" || !name.trim() || name.trim().length > 120) {
      return res.status(400).json({ error: "Valid exam name (1-120 chars) is required" });
    }
    const qErr = validateQuestions(questions);
    if (qErr) return res.status(400).json({ error: qErr });

    const passThresh = Number(passThreshold ?? 60);
    const negMark = Number(negativeMarking ?? 0);
    const unansMarks = Number(unansweredMarks ?? 0);
    if (passThresh < 0 || passThresh > 100 || negMark < 0 || negMark > 10 || unansMarks < -5 || unansMarks > 10) {
      return res.status(400).json({ error: "Invalid marking threshold values" });
    }

    const db = getDb();
    const orgId = getOrgId(req);
    const examId =
      (typeof id === "string" && id.trim()) ||
      name
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/(^-|-$)/g, "") +
        "-" +
        Date.now().toString().slice(-4);

    const existing = await db.get("SELECT id, organization_id FROM examinations WHERE id = ?", examId);
    if (existing && existing.organization_id !== orgId && req.user.role !== ROLES.SUPER_ADMIN) {
      return res.status(403).json({ error: "Cross-tenant access denied" });
    }

    const now = new Date().toISOString();
    await db.tx(async (tx) => {
      if (existing) {
        await tx.run(
          `UPDATE examinations
           SET name = ?, status = ?, subject_id = ?, omr_template_id = ?, pass_threshold = ?, negative_marking = ?, unanswered_marks = ?, auto_finalize_uncertain = ?, match_mode = ?, exam_date = ?, updated_at = ?
           WHERE id = ? AND organization_id = ?`,
          name.trim(),
          status || "published",
          subjectId || "subj-sci101",
          omrTemplateId || "std-omr-20",
          passThresh,
          negMark,
          unansMarks,
          autoFinalizeUncertain ? 1 : 0,
          matchMode || "fuzzy",
          examDate || now.slice(0, 10),
          now,
          examId,
          existing.organization_id
        );
        await tx.run("DELETE FROM questions WHERE exam_id = ?", examId);
      } else {
        await tx.run(
          `INSERT INTO examinations (id, organization_id, name, status, subject_id, class_id, omr_template_id, pass_threshold, negative_marking, unanswered_marks, auto_finalize_uncertain, match_mode, exam_date, created_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'class-10a', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          examId,
          orgId,
          name.trim(),
          status || "published",
          subjectId || "subj-sci101",
          omrTemplateId || "std-omr-20",
          passThresh,
          negMark,
          unansMarks,
          autoFinalizeUncertain ? 1 : 0,
          matchMode || "fuzzy",
          examDate || now.slice(0, 10),
          req.user.id,
          now,
          now
        );
      }

      const insQSql = `INSERT INTO questions (id, exam_id, q_num, q_type, section, expected_answer, points, keywords, rubric_json, partial_credit)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
      for (const q of questions) {
        await tx.run(
          insQSql,
          `${examId}-q${Number(q.q)}`,
          examId,
          Number(q.q),
          q.type || "mcq",
          String(q.section || "General").trim() || "General",
          String(q.answer).trim(),
          Number(q.points) || 1,
          String(q.keywords || ""),
          JSON.stringify(Array.isArray(q.rubric) ? q.rubric : []),
          q.partialCredit ? 1 : 0
        );
      }

      const prevVer = (await tx.get("SELECT COALESCE(MAX(version), 0) AS v FROM answer_keys WHERE exam_id = ?", examId)).v;
      await tx.run(
        "INSERT INTO answer_keys (id, exam_id, version, key_json, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        `key-${examId}-v${prevVer + 1}`, examId, prevVer + 1, JSON.stringify(questions), req.user.id, now
      );

      await writeAuditLog(tx, {
        userId: req.user.id,
        username: req.user.username,
        organizationId: orgId,
        action: existing ? "EXAM_UPDATE" : "EXAM_CREATE",
        resource: `exam:${examId}`,
        details: { name: name.trim(), questionCount: questions.length, status: status || "published" },
        ip: req.ip,
      });
    });

    const updated = (await loadExamsWithQuestions(db, req.user)).find((x) => x.id === examId);
    res.json(updated);
  }
);

router.delete(
  "/keys/:id",
  requireAuth,
  requireRoles(ROLES.SUPER_ADMIN, ROLES.ORG_ADMIN, ROLES.INSTITUTION_ADMIN, ROLES.EXAMINER, ROLES.TEACHER),
  async (req, res) => {
    const db = getDb();
    const orgId = getOrgId(req);
    const total = (await db.get("SELECT COUNT(*) AS c FROM examinations WHERE organization_id = ?", orgId)).c;
    if (total <= 1) {
      return res.status(400).json({ error: "Cannot delete the last examination in your organization." });
    }
    const existing = await db.get("SELECT id, organization_id FROM examinations WHERE id = ?", req.params.id);
    if (!existing) return res.status(404).json({ error: "Examination not found" });
    if (existing.organization_id !== orgId && req.user.role !== ROLES.SUPER_ADMIN) {
      return res.status(403).json({ error: "Cross-tenant access denied" });
    }

    await db.run("DELETE FROM examinations WHERE id = ?", req.params.id);
    await writeAuditLog(db, {
      userId: req.user.id,
      username: req.user.username,
      organizationId: orgId,
      action: "EXAM_DELETE",
      resource: `exam:${req.params.id}`,
      ip: req.ip,
    });
    res.json({ ok: true });
  }
);

// OMR Templates API (Tenant + Shared System Templates)
router.get("/templates", requireAuth, async (req, res) => {
  const db = getDb();
  const orgId = getOrgId(req);
  const rows = await db.all(
    "SELECT * FROM omr_templates WHERE organization_id = ? OR organization_id = 'org-default' ORDER BY created_at ASC",
    orgId
  );
  res.json(
    rows.map((r) => ({
      id: r.id,
      template_id: r.id,
      organizationId: r.organization_id,
      name: r.name,
      question_count: r.question_count,
      options: safeJsonParse(r.options_json, ["A", "B", "C", "D"]),
      calibration: safeJsonParse(r.calibration_json, {}),
      layout: safeJsonParse(r.layout_json, {}),
      updatedAt: r.updated_at,
    }))
  );
});

router.post(
  "/templates",
  requireAuth,
  requireRoles(ROLES.SUPER_ADMIN, ROLES.ORG_ADMIN, ROLES.INSTITUTION_ADMIN, ROLES.EXAMINER, ROLES.TEACHER),
  async (req, res) => {
    const { id, name, question_count, options, calibration } = req.body || {};
    if (!name || typeof name !== "string") return res.status(400).json({ error: "Template name is required" });
    const qCount = Number(question_count);
    if (!Number.isInteger(qCount) || qCount < 1 || qCount > 250) {
      return res.status(400).json({ error: "question_count must be between 1 and 250" });
    }
    const opts = Array.isArray(options) ? options.map((o) => String(o).trim().toUpperCase()).filter(Boolean) : ["A", "B", "C", "D"];
    if (opts.length < 2 || opts.length > 5) {
      return res.status(400).json({ error: "options must contain 2 to 5 choices" });
    }

    const db = getDb();
    const orgId = getOrgId(req);
    const tplId =
      (typeof id === "string" && id.trim()) ||
      name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-") + "-" + Date.now().toString().slice(-4);
    const now = new Date().toISOString();

    await db.run(
      `INSERT INTO omr_templates (id, organization_id, name, question_count, options_json, calibration_json, layout_json, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, '{}', ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET
         organization_id = EXCLUDED.organization_id,
         name = EXCLUDED.name,
         question_count = EXCLUDED.question_count,
         options_json = EXCLUDED.options_json,
         calibration_json = EXCLUDED.calibration_json,
         updated_at = EXCLUDED.updated_at`,
      tplId, orgId, name.trim(), qCount, JSON.stringify(opts), JSON.stringify(calibration || {}), req.user.id, now, now
    );

    await writeAuditLog(db, {
      userId: req.user.id,
      username: req.user.username,
      organizationId: orgId,
      action: "OMR_TEMPLATE_SAVE",
      resource: `template:${tplId}`,
      details: { name: name.trim(), question_count: qCount },
      ip: req.ip,
    });
    res.json({ id: tplId, template_id: tplId, name: name.trim(), question_count: qCount, options: opts, calibration: calibration || {} });
  }
);

// Students & Subjects Directory (Tenant-Isolated)
router.get("/students", requireAuth, async (req, res) => {
  const db = getDb();
  res.json(await db.all("SELECT * FROM students WHERE organization_id = ? ORDER BY roll_number ASC", getOrgId(req)));
});

router.post(
  "/students",
  requireAuth,
  requireRoles(ROLES.SUPER_ADMIN, ROLES.ORG_ADMIN, ROLES.INSTITUTION_ADMIN, ROLES.EXAMINER, ROLES.TEACHER),
  async (req, res) => {
    const { rollNumber, fullName, email, classId } = req.body || {};
    if (!rollNumber || !fullName) return res.status(400).json({ error: "rollNumber and fullName are required" });

    const db = getDb();
    const orgId = getOrgId(req);
    const id = "stu-" + Date.now() + "-" + Math.random().toString(36).slice(2, 6);
    const now = new Date().toISOString();
    try {
      await db.run(
        `INSERT INTO students (id, organization_id, institution_id, class_id, roll_number, full_name, email, created_at)
         VALUES (?, ?, 'inst-default', ?, ?, ?, ?, ?)`,
        id, orgId, classId || "class-10a", String(rollNumber).trim(), String(fullName).trim(), email || "", now
      );
      res.status(201).json({ id, roll_number: String(rollNumber).trim(), full_name: String(fullName).trim(), organizationId: orgId });
    } catch (err) {
      if (err.code === "23505" || String(err.message).toLowerCase().includes("unique")) {
        return res.status(409).json({ error: "Roll number already exists" });
      }
      throw err;
    }
  }
);

router.get("/subjects", requireAuth, async (req, res) => {
  const db = getDb();
  res.json(await db.all("SELECT * FROM subjects ORDER BY code ASC"));
});

module.exports = router;
