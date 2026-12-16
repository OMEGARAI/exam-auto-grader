const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const express = require("express");
const multer = require("multer");
const { getDb, writeAuditLog, trackUsage, createDatabaseBackup, BACKUP_DIR } = require("../db");
const { ROLES, isAdminRole, isGraderRole, requireAuth, requireRoles, verifyUploadMagicBytes } = require("../security");
const { gradeSubmission } = require("../grading");
const { createBatchAndEnqueue, retryFailedInBatch, getOrgUploadDir } = require("../batchWorker");
const { computeRankedSubmissions, buildCsvBuffer, buildExcelBuffer, buildPdfBuffer } = require("../exports");
const { summarizeAnalyticsWithGroq } = require("../groqService");

const router = express.Router();
const OMR_SERVICE_URL = process.env.OMR_SERVICE_URL || "http://127.0.0.1:8001";

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 },
});

function safeJson(raw, fallback) {
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function getOrgId(req) {
  return req.user?.organizationId || "org-default";
}

async function callOmrService(endpoint, formData) {
  const res = await fetch(`${OMR_SERVICE_URL}${endpoint}`, {
    method: "POST",
    body: formData,
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = { detail: text };
  }
  if (!res.ok) {
    const err = new Error(data.detail || `OMR service returned ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

async function computeAnalyticsData(db, orgId, examId) {
  const subs = examId
    ? await db.all(
        "SELECT s.*, subj.name AS subject_name FROM submissions s LEFT JOIN examinations e ON e.id = s.exam_id LEFT JOIN subjects subj ON subj.id = e.subject_id WHERE s.organization_id = ? AND s.exam_id = ?",
        orgId, examId
      )
    : await db.all(
        "SELECT s.*, subj.name AS subject_name FROM submissions s LEFT JOIN examinations e ON e.id = s.exam_id LEFT JOIN subjects subj ON subj.id = e.subject_id WHERE s.organization_id = ?",
        orgId
      );

  const totalExams = (await db.get("SELECT COUNT(*) AS c FROM examinations WHERE organization_id = ?", orgId)).c;
  const totalStudents = (await db.get("SELECT COUNT(*) AS c FROM students WHERE organization_id = ?", orgId)).c;
  const pendingReviewCount = subs.filter((s) => s.review_status === "pending_review").length;

  if (!subs.length) {
    return {
      count: 0,
      totalExams,
      totalStudents,
      avgPct: 0,
      medianPct: 0,
      highPct: 0,
      lowPct: 0,
      passRate: 0,
      uncertaintyTotal: 0,
      pendingReviewCount: 0,
      subjectPerformance: [],
      sectionPerformance: [],
      itemAnalysis: [],
    };
  }

  const pcts = subs.map((s) => s.percentage).sort((a, b) => a - b);
  const sum = pcts.reduce((a, b) => a + b, 0);
  const mid = Math.floor(pcts.length / 2);
  const medianPct = pcts.length % 2 ? pcts[mid] : Math.round((pcts[mid - 1] + pcts[mid]) / 2);
  const passCount = subs.filter((s) => Boolean(s.passed)).length;
  const uncertaintyTotal = subs.reduce((a, s) => a + (s.uncertainty_count || 0), 0);

  const subjMap = new Map();
  for (const s of subs) {
    const subj = s.subject_name || "General";
    if (!subjMap.has(subj)) subjMap.set(subj, { subject: subj, count: 0, sumPct: 0 });
    const entry = subjMap.get(subj);
    entry.count++;
    entry.sumPct += s.percentage;
  }
  const subjectPerformance = Array.from(subjMap.values()).map((x) => ({
    subject: x.subject,
    count: x.count,
    avgPct: Math.round(x.sumPct / x.count),
  }));

  const subIds = subs.map((s) => s.id);
  const placeholders = subIds.map(() => "?").join(",");
  const qRows = await db.all(
    `SELECT g.q_num, g.q_type, g.section, g.status, g.earned, g.max_points, r.detected_answer, r.classification
     FROM grading_results g
     LEFT JOIN responses r ON r.submission_id = g.submission_id AND r.q_num = g.q_num
     WHERE g.submission_id IN (${placeholders})`,
    ...subIds
  );

  const qMap = new Map();
  const secMap = new Map();
  for (const row of qRows) {
    const sec = row.section || "General";
    if (!secMap.has(sec)) secMap.set(sec, { section: sec, earned: 0, total: 0 });
    secMap.get(sec).earned += Number(row.earned) || 0;
    secMap.get(sec).total += Number(row.max_points) || 0;

    if (!qMap.has(row.q_num)) {
      qMap.set(row.q_num, {
        q: row.q_num,
        section: sec,
        type: row.q_type,
        attempts: 0,
        correct: 0,
        partial: 0,
        wrong: 0,
        blank: 0,
        uncertain: 0,
        wrongDist: {},
      });
    }
    const st = qMap.get(row.q_num);
    st.attempts++;
    if (row.status === "correct") st.correct++;
    else if (row.status === "partial") st.partial++;
    else if (row.status === "blank" || row.classification === "BLANK") st.blank++;
    else if (["uncertain", "multiple"].includes(row.status)) st.uncertain++;
    else {
      st.wrong++;
      const det = row.detected_answer || "N/A";
      st.wrongDist[det] = (st.wrongDist[det] || 0) + 1;
    }
  }

  const sectionPerformance = Array.from(secMap.values()).map((s) => ({
    section: s.section,
    avgPct: s.total > 0 ? Math.round((s.earned / s.total) * 100) : 0,
  }));

  const itemAnalysis = Array.from(qMap.values())
    .sort((a, b) => a.q - b.q)
    .map((item) => ({
      ...item,
      accuracyPct: item.attempts ? Math.round(((item.correct + item.partial * 0.5) / item.attempts) * 100) : 0,
    }));

  return {
    count: subs.length,
    totalExams,
    totalStudents,
    avgPct: Math.round(sum / subs.length),
    medianPct,
    highPct: pcts[pcts.length - 1],
    lowPct: pcts[0],
    passRate: Math.round((passCount / subs.length) * 100),
    uncertaintyTotal,
    pendingReviewCount,
    subjectPerformance,
    sectionPerformance,
    itemAnalysis,
  };
}

// Single Photo OMR Analyze + Deterministic Grading + Annotated Image Generation
router.post(
  "/omr/analyze",
  requireAuth,
  requireRoles(ROLES.SUPER_ADMIN, ROLES.ORG_ADMIN, ROLES.INSTITUTION_ADMIN, ROLES.EXAMINER, ROLES.TEACHER),
  upload.single("file"),
  async (req, res, next) => {
    try {
      if (!req.file) return res.status(400).json({ error: "No image or PDF file uploaded" });
      const sig = verifyUploadMagicBytes(req.file.buffer, req.file.originalname);
      if (!sig.valid) return res.status(400).json({ error: sig.reason });

      const db = getDb();
      const orgId = getOrgId(req);
      const imageHash = crypto.createHash("sha256").update(req.file.buffer).digest("hex");

      const examId = req.body.examId || "general-science-101";
      const exam = await db.get("SELECT * FROM examinations WHERE id = ? AND organization_id = ?", examId, orgId);
      if (!exam && req.body.examId) {
        return res.status(404).json({ error: "Examination not found in your organization" });
      }

      const dup = exam
        ? await db.get(
            "SELECT id, student_name, graded_at FROM submissions WHERE image_hash = ? AND exam_id = ? AND organization_id = ?",
            imageHash, exam.id, orgId
          )
        : null;

      const templates = (
        await db.all("SELECT * FROM omr_templates WHERE organization_id = ? OR organization_id = 'org-default'", orgId)
      ).map((t) => ({
        id: t.id,
        template_id: t.id,
        name: t.name,
        question_count: t.question_count,
        options: safeJson(t.options_json, ["A", "B", "C", "D"]),
        calibration: safeJson(t.calibration_json, {}),
      }));

      const requestedTplId = req.body.templateId || exam?.omr_template_id || "std-omr-20";
      const tpl = templates.find((t) => t.id === requestedTplId) || templates[0];
      const clientCal = req.body.calibration ? safeJson(req.body.calibration, {}) : {};
      const mergedCal = { ...(tpl?.calibration || {}), ...clientCal };

      const fd = new FormData();
      fd.append("file", new Blob([req.file.buffer], { type: req.file.mimetype || "application/octet-stream" }), req.file.originalname);
      fd.append("template_config", JSON.stringify({ template_id: tpl.id, question_count: tpl.question_count, options: tpl.options, force_template: Boolean(req.body.forceTemplate === "true") }));
      fd.append("calibration", JSON.stringify(mergedCal));
      fd.append("known_templates", JSON.stringify(templates));
      fd.append("page_index", String(Number(req.body.pageIndex) || 0));

      const omrOut = await callOmrService("/omr/analyze", fd);

      let graded = null;
      if (exam) {
        const keyRows = (
          await db.all(
            "SELECT q_num AS q, q_type AS type, section, expected_answer AS answer, points, keywords, rubric_json, partial_credit FROM questions WHERE exam_id = ? ORDER BY q_num ASC",
            exam.id
          )
        ).map((q) => ({ ...q, partialCredit: Boolean(q.partial_credit), rubric: safeJson(q.rubric_json, []) }));

        graded = gradeSubmission(omrOut.questions, keyRows, {
          matchMode: req.body.matchMode || exam.match_mode || "fuzzy",
          negativeMarking: req.body.negativeMarking !== undefined ? Number(req.body.negativeMarking) : exam.negative_marking,
          unansweredMarks: exam.unanswered_marks ?? 0,
          passThreshold: req.body.passThreshold !== undefined ? Number(req.body.passThreshold) : exam.pass_threshold,
        });
      }

      res.json({
        ...omrOut,
        imageHash,
        duplicateOf: dup || null,
        examId: exam?.id || examId,
        grading: graded,
      });
    } catch (err) {
      if (err.cause && err.cause.code === "ECONNREFUSED") {
        return res.status(503).json({ error: "Python OMR service is offline. Start it with: uvicorn omr_service.main:app --port 8001" });
      }
      next(err);
    }
  }
);

router.post("/omr/preprocess", requireAuth, upload.single("file"), async (req, res, next) => {
  try {
    if (!req.file) return res.status(400).json({ error: "No file uploaded" });
    const sig = verifyUploadMagicBytes(req.file.buffer, req.file.originalname);
    if (!sig.valid) return res.status(400).json({ error: sig.reason });

    const fd = new FormData();
    fd.append("file", new Blob([req.file.buffer]), req.file.originalname);
    fd.append("page_index", String(Number(req.body.pageIndex) || 0));
    const out = await callOmrService("/omr/preprocess", fd);
    res.json(out);
  } catch (err) {
    if (err.cause && err.cause.code === "ECONNREFUSED") {
      return res.status(503).json({ error: "Python OMR service is offline" });
    }
    next(err);
  }
});

router.post("/omr/template-sheet", requireAuth, async (req, res, next) => {
  try {
    const r = await fetch(`${OMR_SERVICE_URL}/omr/template/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(req.body || {}),
    });
    const data = await r.json();
    if (!r.ok) return res.status(r.status).json({ error: data.detail || "Template generation failed" });
    res.json(data);
  } catch (err) {
    if (err.cause && err.cause.code === "ECONNREFUSED") {
      return res.status(503).json({ error: "Python OMR service is offline" });
    }
    next(err);
  }
});

// ==================== SERVER-SIDE BULK BATCH PROCESSING ====================
router.post(
  "/batches",
  requireAuth,
  requireRoles(ROLES.SUPER_ADMIN, ROLES.ORG_ADMIN, ROLES.INSTITUTION_ADMIN, ROLES.EXAMINER, ROLES.TEACHER),
  upload.array("files", 200),
  async (req, res, next) => {
    try {
      const files = req.files || [];
      if (!files.length) return res.status(400).json({ error: "No files uploaded to batch" });
      for (const f of files) {
        const sig = verifyUploadMagicBytes(f.buffer, f.originalname);
        if (!sig.valid) return res.status(400).json({ error: sig.reason });
      }
      const examId = req.body.examId;
      if (!examId) return res.status(400).json({ error: "examId is required" });

      const batch = await createBatchAndEnqueue({
        files,
        examId,
        templateId: req.body.templateId,
        user: req.user,
        ip: req.ip,
      });
      res.status(202).json(batch);
    } catch (err) {
      next(err);
    }
  }
);

router.get("/batches", requireAuth, async (req, res, next) => {
  try {
    const db = getDb();
    const rows = await db.all(
      `SELECT b.*, e.name AS exam_name
       FROM upload_batches b
       LEFT JOIN examinations e ON e.id = b.exam_id
       WHERE b.organization_id = ?
       ORDER BY b.created_at DESC
       LIMIT 50`,
      getOrgId(req)
    );
    res.json(rows);
  } catch (err) {
    next(err);
  }
});

router.get("/batches/:id", requireAuth, async (req, res, next) => {
  try {
    const db = getDb();
    const orgId = getOrgId(req);
    const batch = await db.get("SELECT * FROM upload_batches WHERE id = ? AND organization_id = ?", req.params.id, orgId);
    if (!batch) return res.status(404).json({ error: "Batch not found" });
    const sheets = await db.all("SELECT * FROM uploaded_sheets WHERE batch_id = ? ORDER BY created_at ASC", batch.id);
    res.json({ batch, sheets });
  } catch (err) {
    next(err);
  }
});

router.post(
  "/batches/:id/retry",
  requireAuth,
  requireRoles(ROLES.SUPER_ADMIN, ROLES.ORG_ADMIN, ROLES.INSTITUTION_ADMIN, ROLES.EXAMINER, ROLES.TEACHER),
  async (req, res, next) => {
    try {
      const out = await retryFailedInBatch(req.params.id, getOrgId(req), req.user.id);
      res.json({ ok: true, ...out });
    } catch (err) {
      next(err);
    }
  }
);

// ==================== SUBMISSIONS, RANKINGS & REVIEW QUEUE ====================
router.get("/submissions", requireAuth, async (req, res, next) => {
  try {
    const db = getDb();
    const orgId = getOrgId(req);
    const { examId, search = "", reviewStatus = "", limit = 100, offset = 0 } = req.query;
    const lim = Math.min(500, Math.max(1, Number(limit) || 100));
    const off = Math.max(0, Number(offset) || 0);

    let ranked = await computeRankedSubmissions(db, orgId, examId || null);
  if (req.user.role === ROLES.STUDENT) {
    ranked = ranked.filter((s) => s.student_roll === req.user.username || s.student_name === req.user.fullName);
  }
  if (reviewStatus) {
    ranked = ranked.filter((s) => s.review_status === reviewStatus);
  }
  if (search) {
    const q = String(search).toLowerCase();
    ranked = ranked.filter(
      (s) =>
        s.student_name.toLowerCase().includes(q) ||
        s.student_roll.toLowerCase().includes(q) ||
        (s.exam_name || "").toLowerCase().includes(q)
    );
  }

  const sliced = ranked.slice(off, off + lim).map((s) => ({
    id: s.id,
    rank: s.rank,
    examId: s.exam_id,
    examName: s.exam_name || "Exam",
    studentName: s.student_name,
    studentId: s.student_roll,
    setCode: s.set_code,
    earned: s.earned,
    total: s.total,
    percentage: s.percentage,
    grade: s.grade,
    passed: Boolean(s.passed),
    correctCount: s.correct_count ?? 0,
    incorrectCount: s.incorrect_count ?? 0,
    blankCount: s.blank_count ?? 0,
    uncertaintyCount: s.uncertainty_count ?? 0,
    reviewStatus: s.review_status || "approved",
    hasAnnotatedImage: Boolean(s.annotated_path),
    hasOriginalImage: Boolean(s.original_path),
    alignmentMethod: s.alignment_method,
    gradedAt: s.graded_at,
  }));

  res.json(sliced);
  } catch (err) {
    next(err);
  }
});

router.get("/review-queue", requireAuth, async (req, res, next) => {
  try {
    const db = getDb();
    const rows = await db.all(
      `SELECT s.*, e.name AS exam_name
       FROM submissions s
       LEFT JOIN examinations e ON e.id = s.exam_id
       WHERE s.organization_id = ? AND (s.review_status = 'pending_review' OR s.uncertainty_count > 0)
       ORDER BY s.graded_at DESC`,
      getOrgId(req)
    );
    res.json(
      rows.map((s) => ({
        id: s.id,
        examId: s.exam_id,
        examName: s.exam_name || "Exam",
        studentName: s.student_name,
        studentId: s.student_roll,
        earned: s.earned,
        total: s.total,
        percentage: s.percentage,
        uncertaintyCount: s.uncertainty_count,
        reviewStatus: s.review_status,
        gradedAt: s.graded_at,
      }))
    );
  } catch (err) {
    next(err);
  }
});

router.get("/submissions/:id", requireAuth, async (req, res, next) => {
  try {
    const db = getDb();
    const sub = await db.get(
      `SELECT s.*, e.name AS exam_name
       FROM submissions s
       LEFT JOIN examinations e ON e.id = s.exam_id
       WHERE s.id = ? AND s.organization_id = ?`,
      req.params.id, getOrgId(req)
    );
    if (!sub) return res.status(404).json({ error: "Submission not found" });

    const responses = await db.all("SELECT * FROM responses WHERE submission_id = ? ORDER BY q_num ASC", sub.id);
    const results = await db.all("SELECT * FROM grading_results WHERE submission_id = ? ORDER BY q_num ASC", sub.id);
    const overrides = await db.all("SELECT * FROM manual_overrides WHERE submission_id = ? ORDER BY overridden_at DESC", sub.id);
    const reviews = await db.all("SELECT * FROM review_records WHERE submission_id = ? ORDER BY created_at DESC", sub.id);

  const respMap = new Map(responses.map((r) => [r.q_num, r]));
  const mergedResults = results.map((g) => {
    const r = respMap.get(g.q_num) || {};
    return {
      q: g.q_num,
      section: g.section || "General",
      type: g.q_type,
      expected: g.expected_answer,
      detected: r.detected_answer ?? null,
      classification: r.classification || "ANSWERED",
      confidence: r.confidence ?? 100,
      fill_percentage: r.fill_percentage ?? 0,
      bubble_scores: safeJson(r.bubble_scores_json, {}),
      earned: g.earned,
      points: g.max_points,
      status: g.status,
      requiresReview: Boolean(g.requires_review),
      examinerApproved: Boolean(g.examiner_approved),
    };
  });

    res.json({
      ...sub,
      passed: Boolean(sub.passed),
      sectionScores: safeJson(sub.section_scores_json, {}),
      hasAnnotatedImage: Boolean(sub.annotated_path),
      hasOriginalImage: Boolean(sub.original_path),
      results: mergedResults,
      overrides,
      reviews,
    });
  } catch (err) {
    next(err);
  }
});

// Tenant-Authorized File Downloads (Original & Annotated Sheet)
router.get("/submissions/:id/original", requireAuth, async (req, res, next) => {
  try {
    const db = getDb();
    const sub = await db.get("SELECT original_path FROM submissions WHERE id = ? AND organization_id = ?", req.params.id, getOrgId(req));
    if (!sub || !sub.original_path || !fs.existsSync(sub.original_path)) {
      return res.status(404).json({ error: "Original sheet file not found" });
    }
    res.sendFile(path.resolve(sub.original_path));
  } catch (err) {
    next(err);
  }
});

router.get("/submissions/:id/annotated", requireAuth, async (req, res, next) => {
  try {
    const db = getDb();
    const sub = await db.get("SELECT annotated_path FROM submissions WHERE id = ? AND organization_id = ?", req.params.id, getOrgId(req));
    if (!sub || !sub.annotated_path || !fs.existsSync(sub.annotated_path)) {
      return res.status(404).json({ error: "Annotated sheet image not found" });
    }
    res.sendFile(path.resolve(sub.annotated_path));
  } catch (err) {
    next(err);
  }
});

async function persistSubmissionTx(db, payload, user, ip) {
  const orgId = user.organizationId || "org-default";
  const {
    examId,
    studentName,
    studentId: studentRoll,
    setCode,
    earned,
    total,
    percentage,
    grade,
    passed,
    uncertaintyCount,
    alignmentMethod,
    imageHash,
    annotatedImageDataUrl,
    results,
  } = payload;

  const validExam =
    (await db.get("SELECT * FROM examinations WHERE id = ? AND organization_id = ?", examId, orgId)) ||
    (await db.get("SELECT * FROM examinations WHERE organization_id = ? LIMIT 1", orgId));
  if (!validExam) {
    const err = new Error("No examination exists in your organization");
    err.status = 400;
    throw err;
  }

  const subId = "sub-" + Date.now() + "-" + Math.random().toString(36).slice(2, 6);
  const now = new Date().toISOString();
  const roll = String(studentRoll || "-").trim() || "-";
  const sName = String(studentName || "Unnamed Student").trim() || "Unnamed Student";

  let linkedStudentId = null;
  if (roll !== "-") {
    const existingStu = await db.get("SELECT id FROM students WHERE roll_number = ? AND organization_id = ?", roll, orgId);
    if (existingStu) {
      linkedStudentId = existingStu.id;
    } else {
      linkedStudentId = "stu-" + Date.now() + "-" + Math.random().toString(36).slice(2, 5);
      await db.run(
        "INSERT INTO students (id, organization_id, institution_id, class_id, roll_number, full_name, created_at) VALUES (?, ?, 'inst-default', 'class-10a', ?, ?, ?) ON CONFLICT DO NOTHING",
        linkedStudentId, orgId, roll, sName, now
      );
    }
  }

  let annotatedPath = null;
  if (typeof annotatedImageDataUrl === "string" && annotatedImageDataUrl.startsWith("data:image/")) {
    const b64 = annotatedImageDataUrl.split(",")[1];
    annotatedPath = path.join(getOrgUploadDir(orgId), `${subId}_annotated.png`);
    fs.writeFileSync(annotatedPath, Buffer.from(b64, "base64"));
  }

  const unc = Number(uncertaintyCount) || 0;
  const reviewStatus = unc > 0 && !validExam.auto_finalize_uncertain ? "pending_review" : "approved";
  const resArr = Array.isArray(results) ? results : [];
  const cCnt = resArr.filter((r) => r.status === "correct").length;
  const iCnt = resArr.filter((r) => r.status === "wrong").length;
  const bCnt = resArr.filter((r) => r.status === "blank").length;

  await db.run(
    `INSERT INTO submissions (id, organization_id, exam_id, student_id, student_name, student_roll, set_code, earned, total, percentage, grade, passed, uncertainty_count, alignment_method, image_hash, review_status, annotated_path, correct_count, incorrect_count, blank_count, graded_by, graded_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    subId,
    orgId,
    validExam.id,
    linkedStudentId,
    sName,
    roll,
    setCode || null,
    Number(earned) || 0,
    Number(total) || 0,
    Number(percentage) || 0,
    String(grade || "F"),
    passed ? 1 : 0,
    unc,
    alignmentMethod || "ocr",
    imageHash || null,
    reviewStatus,
    annotatedPath,
    cCnt,
    iCnt,
    bCnt,
    user.id,
    now
  );

  const insRespSql = `INSERT INTO responses (id, submission_id, q_num, detected_answer, classification, confidence, fill_percentage, bubble_scores_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`;
  const insGrSql = `INSERT INTO grading_results (id, submission_id, q_num, q_type, section, expected_answer, earned, max_points, status, requires_review, examiner_approved, ai_assisted, rubric_breakdown_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

  for (const r of resArr) {
    const qNum = Number(r.q);
    await db.run(
      insRespSql,
      `${subId}-r${qNum}`,
      subId,
      qNum,
      r.detected ?? null,
      r.omrStatus || r.classification || (r.detected ? "ANSWERED" : "BLANK"),
      Number(r.confidence ?? 100),
      Number(r.fill_percentage ?? 0),
      JSON.stringify(r.bubble_scores || {})
    );
    await db.run(
      insGrSql,
      `${subId}-g${qNum}`,
      subId,
      qNum,
      r.type || "mcq",
      r.section || "General",
      String(r.expected || r.answer || ""),
      Number(r.earned) || 0,
      Number(r.points) || 1,
      r.status || "wrong",
      r.requiresReview ? 1 : 0,
      r.examinerApproved || r.overridden ? 1 : 0,
      r.aiAssisted ? 1 : 0,
      JSON.stringify(r.rubricBreakdown || [])
    );
  }

  await trackUsage(db, orgId, "sheets_processed", 1);
  await writeAuditLog(db, {
    userId: user.id,
    username: user.username,
    organizationId: orgId,
    action: "SUBMISSION_CREATE",
    resource: `submission:${subId}`,
    details: { studentName: sName, examId: validExam.id, earned, total, percentage },
    ip,
  });

  return { id: subId, studentName: sName, studentId: roll, examId: validExam.id, earned, total, percentage, grade, passed: Boolean(passed), reviewStatus, gradedAt: now };
}

router.post(
  "/submissions",
  requireAuth,
  requireRoles(ROLES.SUPER_ADMIN, ROLES.ORG_ADMIN, ROLES.INSTITUTION_ADMIN, ROLES.EXAMINER, ROLES.TEACHER),
  async (req, res, next) => {
    try {
      const { earned, total } = req.body || {};
      if (earned === undefined || total === undefined) {
        return res.status(400).json({ error: "earned and total are required" });
      }
      const db = getDb();
      const entry = await db.tx((tx) => persistSubmissionTx(tx, req.body, req.user, req.ip));
      res.status(201).json(entry);
    } catch (err) {
      next(err);
    }
  }
);

router.post(
  "/submissions/bulk",
  requireAuth,
  requireRoles(ROLES.SUPER_ADMIN, ROLES.ORG_ADMIN, ROLES.INSTITUTION_ADMIN, ROLES.EXAMINER, ROLES.TEACHER),
  async (req, res, next) => {
    try {
      const { submissions } = req.body || {};
      if (!Array.isArray(submissions) || !submissions.length || submissions.length > 500) {
        return res.status(400).json({ error: "submissions[] (1-500 items) is required" });
      }
      const db = getDb();
      const entries = await db.tx(async (tx) => {
        const out = [];
        for (const s of submissions) {
          out.push(await persistSubmissionTx(tx, s, req.user, req.ip));
        }
        return out;
      });
      res.status(201).json({ count: entries.length, entries });
    } catch (err) {
      next(err);
    }
  }
);

router.post(
  "/submissions/:id/override",
  requireAuth,
  requireRoles(ROLES.SUPER_ADMIN, ROLES.ORG_ADMIN, ROLES.INSTITUTION_ADMIN, ROLES.EXAMINER, ROLES.TEACHER, ROLES.REVIEWER),
  async (req, res, next) => {
    try {
      const { q, newDetected, newStatus, newEarned, reason } = req.body || {};
      const qNum = Number(q);
      if (!Number.isInteger(qNum) || !["correct", "partial", "wrong", "blank"].includes(newStatus)) {
        return res.status(400).json({ error: "Valid q and newStatus (correct|partial|wrong|blank) required" });
      }

      const db = getDb();
      const orgId = getOrgId(req);
      const sub = await db.get(
        "SELECT s.*, e.pass_threshold FROM submissions s LEFT JOIN examinations e ON e.id = s.exam_id WHERE s.id = ? AND s.organization_id = ?",
        req.params.id, orgId
      );
      if (!sub) return res.status(404).json({ error: "Submission not found" });

      const oldGr = await db.get("SELECT * FROM grading_results WHERE submission_id = ? AND q_num = ?", sub.id, qNum);
      const oldResp = await db.get("SELECT * FROM responses WHERE submission_id = ? AND q_num = ?", sub.id, qNum);
      if (!oldGr) return res.status(404).json({ error: `Question ${qNum} not found in submission` });

      const earnedVal =
        newEarned !== undefined
          ? Number(newEarned)
          : newStatus === "correct"
          ? oldGr.max_points
          : newStatus === "partial"
          ? Number((oldGr.max_points * 0.5).toFixed(2))
          : 0;

      const now = new Date().toISOString();
      const out = await db.tx(async (tx) => {
        await tx.run("UPDATE grading_results SET earned = ?, status = ?, requires_review = 0, examiner_approved = 1 WHERE id = ?",
          earnedVal, newStatus, oldGr.id
        );

        if (oldResp && newDetected !== undefined) {
          await tx.run("UPDATE responses SET detected_answer = ?, classification = 'ANSWERED' WHERE id = ?", newDetected, oldResp.id);
        }

        await tx.run(
          `INSERT INTO manual_overrides (id, submission_id, q_num, old_detected, new_detected, old_status, new_status, old_earned, new_earned, reason, overridden_by, overridden_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          "ovr-" + Date.now() + "-" + Math.random().toString(36).slice(2, 6),
          sub.id,
          qNum,
          oldResp?.detected_answer ?? null,
          newDetected !== undefined ? newDetected : oldResp?.detected_answer ?? null,
          oldGr.status,
          newStatus,
          oldGr.earned,
          earnedVal,
          String(reason || "Examiner manual verification"),
          req.user.id,
          now
        );

        await tx.run(
          "INSERT INTO review_records (id, organization_id, submission_id, q_num, reviewer_id, decision, notes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          "rev-" + Date.now() + "-" + Math.random().toString(36).slice(2, 6), orgId, sub.id, qNum, req.user.id, newStatus, String(reason || ""), now
        );

        const allGr = await tx.all("SELECT earned, max_points, status, requires_review FROM grading_results WHERE submission_id = ?", sub.id);
        const total = Number(allGr.reduce((s, r) => s + r.max_points, 0).toFixed(2));
        const earned = Number(allGr.reduce((s, r) => s + r.earned, 0).toFixed(2));
        const percentage = total > 0 ? Math.round((earned / total) * 100) : 0;
        const passThresh = sub.pass_threshold ?? 60;
        const passed = percentage >= passThresh ? 1 : 0;
        const grade = percentage >= 90 ? "A" : percentage >= 80 ? "B" : percentage >= 70 ? "C" : percentage >= 60 ? "D" : "F";
        const unc = allGr.filter((r) => r.requires_review).length;
        const revStatus = unc === 0 ? "approved" : "pending_review";
        const cCnt = allGr.filter((r) => r.status === "correct").length;
        const iCnt = allGr.filter((r) => r.status === "wrong").length;
        const bCnt = allGr.filter((r) => r.status === "blank").length;

        await tx.run(
          "UPDATE submissions SET earned = ?, total = ?, percentage = ?, grade = ?, passed = ?, uncertainty_count = ?, review_status = ?, correct_count = ?, incorrect_count = ?, blank_count = ? WHERE id = ?",
          earned, total, percentage, grade, passed, unc, revStatus, cCnt, iCnt, bCnt, sub.id
        );

        await writeAuditLog(tx, {
          userId: req.user.id,
          username: req.user.username,
          organizationId: orgId,
          action: "MANUAL_OVERRIDE",
          resource: `submission:${sub.id}:q${qNum}`,
          details: { oldStatus: oldGr.status, newStatus, oldEarned: oldGr.earned, newEarned: earnedVal, reason },
          ip: req.ip,
        });

        return { ok: true, earned, total, percentage, grade, passed: Boolean(passed), uncertaintyCount: unc, reviewStatus: revStatus };
      });
      res.json(out);
    } catch (err) {
      next(err);
    }
  }
);

router.post(
  "/submissions/:id/approve-review",
  requireAuth,
  requireRoles(ROLES.SUPER_ADMIN, ROLES.ORG_ADMIN, ROLES.INSTITUTION_ADMIN, ROLES.EXAMINER, ROLES.TEACHER, ROLES.REVIEWER),
  async (req, res, next) => {
    try {
      const db = getDb();
      const orgId = getOrgId(req);
      const sub = await db.get("SELECT id FROM submissions WHERE id = ? AND organization_id = ?", req.params.id, orgId);
      if (!sub) return res.status(404).json({ error: "Submission not found" });

      await db.run("UPDATE grading_results SET requires_review = 0, examiner_approved = 1 WHERE submission_id = ?", sub.id);
      await db.run("UPDATE submissions SET uncertainty_count = 0, review_status = 'approved' WHERE id = ?", sub.id);
      await writeAuditLog(db, {
        userId: req.user.id,
        username: req.user.username,
        organizationId: orgId,
        action: "REVIEW_APPROVED",
        resource: `submission:${sub.id}`,
        ip: req.ip,
      });
      res.json({ ok: true, reviewStatus: "approved" });
    } catch (err) {
      next(err);
    }
  }
);

router.delete(
  "/submissions/:id",
  requireAuth,
  requireRoles(ROLES.SUPER_ADMIN, ROLES.ORG_ADMIN, ROLES.INSTITUTION_ADMIN, ROLES.EXAMINER, ROLES.TEACHER),
  async (req, res, next) => {
    try {
      const db = getDb();
      const orgId = getOrgId(req);
      const info = await db.run("DELETE FROM submissions WHERE id = ? AND organization_id = ?", req.params.id, orgId);
      if (info.changes === 0) return res.status(404).json({ error: "Submission not found" });

      await writeAuditLog(db, {
        userId: req.user.id,
        username: req.user.username,
        organizationId: orgId,
        action: "SUBMISSION_DELETE",
        resource: `submission:${req.params.id}`,
        ip: req.ip,
      });
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  }
);

// ==================== ANALYTICS, GROQ SUMMARY & EXPORT CENTRE ====================
router.get("/analytics", requireAuth, async (req, res, next) => {
  try {
    const db = getDb();
    res.json(await computeAnalyticsData(db, getOrgId(req), req.query.examId || null));
  } catch (err) {
    next(err);
  }
});

router.post("/analytics/summarize", requireAuth, async (req, res, next) => {
  try {
    const db = getDb();
    const orgId = getOrgId(req);
    const examId = req.body?.examId || null;
    const analytics = await computeAnalyticsData(db, orgId, examId);
    if (!analytics.count) {
      return res.status(400).json({ error: "No graded submissions available to summarize" });
    }
    const exam = examId ? await db.get("SELECT name FROM examinations WHERE id = ? AND organization_id = ?", examId, orgId) : null;
    const out = await summarizeAnalyticsWithGroq(analytics, exam?.name || "All Examinations");
    res.json({ ok: true, ...out });
  } catch (err) {
    if (err.code === "GROQ_NOT_CONFIGURED") {
      return res.status(400).json({ error: "Groq API key is not configured on the server" });
    }
    next(err);
  }
});

router.get("/exports/csv", requireAuth, async (req, res, next) => {
  try {
    const buf = await buildCsvBuffer(getDb(), getOrgId(req), req.query.examId || null);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="omr-results.csv"');
    res.send(buf);
  } catch (err) {
    next(err);
  }
});

router.get("/exports/xlsx", requireAuth, async (req, res, next) => {
  try {
    const db = getDb();
    const orgId = getOrgId(req);
    const examId = req.query.examId || null;
    const analytics = await computeAnalyticsData(db, orgId, examId);
    const buf = await buildExcelBuffer(db, orgId, examId, analytics);
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", 'attachment; filename="omr-consolidated-results.xlsx"');
    res.send(Buffer.from(buf));
  } catch (err) {
    next(err);
  }
});

router.get("/exports/pdf", requireAuth, async (req, res, next) => {
  try {
    const db = getDb();
    const orgId = getOrgId(req);
    const examId = req.query.examId || null;
    const analytics = await computeAnalyticsData(db, orgId, examId);
    const buf = await buildPdfBuffer(db, orgId, examId, analytics);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", 'attachment; filename="omr-consolidated-report.pdf"');
    res.send(buf);
  } catch (err) {
    next(err);
  }
});

// ==================== AUDIT LOGS & BACKUPS ====================
router.get("/audit-logs", requireAuth, requireRoles(ROLES.SUPER_ADMIN, ROLES.ORG_ADMIN, ROLES.INSTITUTION_ADMIN), async (req, res, next) => {
  try {
    const db = getDb();
    const rows =
      req.user.role === ROLES.SUPER_ADMIN
        ? await db.all("SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT 200")
        : await db.all("SELECT * FROM audit_logs WHERE organization_id = ? ORDER BY created_at DESC LIMIT 200", getOrgId(req));
    res.json(rows);
  } catch (err) {
    next(err);
  }
});

router.post("/backup", requireAuth, requireRoles(ROLES.SUPER_ADMIN, ROLES.ORG_ADMIN, ROLES.INSTITUTION_ADMIN), async (req, res, next) => {
  try {
    const info = await createDatabaseBackup();
    await writeAuditLog(getDb(), {
      userId: req.user.id,
      username: req.user.username,
      organizationId: getOrgId(req),
      action: "DB_BACKUP",
      resource: info.filename || "postgres",
      ip: req.ip,
    });
    res.json({ ok: true, filename: info.filename, sizeBytes: info.sizeBytes, mode: info.mode, message: info.message });
  } catch (err) {
    next(err);
  }
});

router.get("/backups", requireAuth, requireRoles(ROLES.SUPER_ADMIN, ROLES.ORG_ADMIN, ROLES.INSTITUTION_ADMIN), (req, res) => {
  const files = fs.existsSync(BACKUP_DIR)
    ? fs.readdirSync(BACKUP_DIR).filter((f) => f.endsWith(".db")).sort().reverse()
    : [];
  res.json(files);
});

module.exports = router;
