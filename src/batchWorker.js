/**
 * Background Bulk OMR Processing Worker
 * - Stores original uploaded images/PDFs untouched under data/uploads/<orgId>/
 * - Splits multi-page PDFs into individual sheet tasks
 * - Controlled concurrency (2 workers) with per-sheet error isolation
 * - Detects duplicate image hashes, grades via src/grading.js, generates annotated PNGs,
 *   enforces review policy for uncertain marks, and records usage metrics.
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { getDb, UPLOADS_DIR, writeAuditLog, trackUsage } = require("./db");
const { gradeSubmission } = require("./grading");

const OMR_SERVICE_URL = process.env.OMR_SERVICE_URL || "http://127.0.0.1:8001";
const activeBatchRuns = new Set();

function safeJson(raw, fallback) {
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function getOrgUploadDir(orgId) {
  const dir = path.join(UPLOADS_DIR, String(orgId || "org-default").replace(/[^a-zA-Z0-9_-]/g, "_"));
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

async function getPdfPages(buffer, filename) {
  const isPdf = filename.toLowerCase().endsWith(".pdf") || buffer.subarray(0, 4).toString("ascii") === "%PDF";
  if (!isPdf) return 1;
  try {
    const fd = new FormData();
    fd.append("file", new Blob([buffer], { type: "application/pdf" }), filename);
    const res = await fetch(`${OMR_SERVICE_URL}/omr/pdf-info`, { method: "POST", body: fd });
    if (res.ok) {
      const data = await res.json();
      return Math.max(1, Number(data.page_count) || 1);
    }
  } catch {
    // Fallback to 1 page if OMR offline
  }
  return 1;
}

async function createBatchAndEnqueue({ files, examId, templateId, user, ip }) {
  const db = getDb();
  const orgId = user.organizationId || "org-default";
  const exam = db.prepare("SELECT * FROM examinations WHERE id = ? AND organization_id = ?").get(examId, orgId);
  if (!exam) {
    const err = new Error("Examination not found in your organization");
    err.status = 404;
    throw err;
  }

  const batchId = "bat-" + Date.now() + "-" + Math.random().toString(36).slice(2, 6);
  const now = new Date().toISOString();
  const orgDir = getOrgUploadDir(orgId);

  const sheetRows = [];
  for (const file of files) {
    const hash = crypto.createHash("sha256").update(file.buffer).digest("hex");
    const ext = path.extname(file.originalname || ".bin").replace(/[^a-zA-Z0-9.]/g, "") || ".bin";
    const storedName = `${batchId}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}${ext}`;
    const storedPath = path.join(orgDir, storedName);
    fs.writeFileSync(storedPath, file.buffer);

    const pageCount = await getPdfPages(file.buffer, file.originalname || "");
    for (let p = 1; p <= pageCount; p++) {
      sheetRows.push({
        id: "sht-" + Date.now() + "-" + Math.random().toString(36).slice(2, 7),
        originalFilename: pageCount > 1 ? `${file.originalname} (Page ${p})` : file.originalname,
        storedPath,
        imageHash: pageCount > 1 ? `${hash}:p${p}` : hash,
        pageNumber: p,
      });
    }
  }

  db.exec("BEGIN;");
  try {
    db.prepare(
      `INSERT INTO upload_batches (id, organization_id, exam_id, template_id, status, total_sheets, processed_sheets, failed_sheets, created_by, created_at)
       VALUES (?, ?, ?, ?, 'processing', ?, 0, 0, ?, ?)`
    ).run(batchId, orgId, exam.id, templateId || exam.omr_template_id || "std-omr-20", sheetRows.length, user.id, now);

    const insSht = db.prepare(
      `INSERT INTO uploaded_sheets (id, batch_id, organization_id, exam_id, original_filename, stored_path, image_hash, page_number, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?)`
    );
    for (const s of sheetRows) {
      insSht.run(s.id, batchId, orgId, exam.id, s.originalFilename, s.storedPath, s.imageHash, s.pageNumber, now);
    }

    writeAuditLog(db, {
      userId: user.id,
      username: user.username,
      organizationId: orgId,
      action: "BATCH_CREATE",
      resource: `batch:${batchId}`,
      details: { examId: exam.id, sheetCount: sheetRows.length },
      ip,
    });
    db.exec("COMMIT;");
  } catch (err) {
    db.exec("ROLLBACK;");
    throw err;
  }

  // Trigger asynchronous background worker without blocking HTTP response
  setImmediate(() => processBatch(batchId, orgId, user.id));
  return { batchId, totalSheets: sheetRows.length, status: "processing" };
}

async function processSingleSheet(sheet, batch, exam, tpl, templates, keyRows, userId) {
  const db = getDb();
  const orgId = batch.organization_id;

  // Duplicate check within same exam & organization
  const existingDup = db
    .prepare("SELECT id, student_name FROM submissions WHERE image_hash = ? AND exam_id = ? AND organization_id = ?")
    .get(sheet.image_hash, exam.id, orgId);
  if (existingDup) {
    db.prepare("UPDATE uploaded_sheets SET status = 'duplicate', submission_id = ?, error_message = ?, processed_at = ? WHERE id = ?").run(
      existingDup.id,
      `Duplicate of existing submission (${existingDup.student_name})`,
      new Date().toISOString(),
      sheet.id
    );
    return { ok: true, duplicate: true };
  }

  const fileBuf = fs.readFileSync(sheet.stored_path);
  const fd = new FormData();
  fd.append("file", new Blob([fileBuf]), path.basename(sheet.stored_path));
  fd.append(
    "template_config",
    JSON.stringify({
      template_id: tpl.id,
      question_count: tpl.question_count,
      options: tpl.options,
    })
  );
  fd.append("calibration", JSON.stringify(tpl.calibration || {}));
  fd.append("known_templates", JSON.stringify(templates));
  fd.append("page_index", String(Math.max(0, sheet.page_number - 1)));

  const res = await fetch(`${OMR_SERVICE_URL}/omr/analyze`, { method: "POST", body: fd });
  const text = await res.text();
  let omrOut;
  try {
    omrOut = JSON.parse(text);
  } catch {
    throw new Error(`Invalid OMR service response: ${text.slice(0, 120)}`);
  }
  if (!res.ok) throw new Error(omrOut.detail || `OMR error (${res.status})`);

  const graded = gradeSubmission(omrOut.questions, keyRows, {
    matchMode: exam.match_mode || "fuzzy",
    negativeMarking: exam.negative_marking,
    unansweredMarks: exam.unanswered_marks,
    passThreshold: exam.pass_threshold,
  });

  // Request annotated PNG from Python OMR service and persist to disk
  let annotatedPath = null;
  try {
    const annFd = new FormData();
    annFd.append("file", new Blob([fileBuf]), path.basename(sheet.stored_path));
    annFd.append("graded_results", JSON.stringify(graded.results.map((r, i) => ({ ...r, bubbles: omrOut.questions[i]?.bubbles || [] }))));
    annFd.append("summary", JSON.stringify(graded.summary));
    annFd.append("template_id", omrOut.template_id || tpl.id);
    annFd.append("page_index", String(Math.max(0, sheet.page_number - 1)));
    const annRes = await fetch(`${OMR_SERVICE_URL}/omr/annotate`, { method: "POST", body: annFd });
    if (annRes.ok) {
      const annData = await annRes.json();
      if (annData.annotated_image) {
        const b64 = annData.annotated_image.split(",")[1];
        annotatedPath = path.join(getOrgUploadDir(orgId), `${sheet.id}_annotated.png`);
        fs.writeFileSync(annotatedPath, Buffer.from(b64, "base64"));
      }
    }
  } catch {
    // Non-fatal if annotation write fails
  }

  const subId = "sub-" + Date.now() + "-" + Math.random().toString(36).slice(2, 6);
  const now = new Date().toISOString();
  const sName = sheet.original_filename.replace(/\.[^.\s]+(\s*\(Page \d+\))?$/i, "$1");
  const reviewStatus = graded.summary.uncertaintyCount > 0 && !exam.auto_finalize_uncertain ? "pending_review" : "approved";

  db.exec("BEGIN;");
  try {
    db.prepare(
      `INSERT INTO submissions (id, organization_id, exam_id, student_name, student_roll, set_code, earned, total, percentage, grade, passed, uncertainty_count, alignment_method, image_hash, review_status, original_path, annotated_path, correct_count, incorrect_count, blank_count, section_scores_json, graded_by, graded_at)
       VALUES (?, ?, ?, ?, '-', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      subId,
      orgId,
      exam.id,
      sName,
      omrOut.detected_set_code || null,
      graded.summary.earned,
      graded.summary.total,
      graded.summary.percentage,
      graded.summary.grade,
      graded.summary.passed ? 1 : 0,
      graded.summary.uncertaintyCount,
      omrOut.alignment_method || "omr",
      sheet.image_hash,
      reviewStatus,
      sheet.stored_path,
      annotatedPath,
      graded.summary.correctCount,
      graded.summary.incorrectCount,
      graded.summary.blankCount,
      JSON.stringify(graded.summary.sectionScores || {}),
      userId,
      now
    );

    const insResp = db.prepare(
      `INSERT INTO responses (id, submission_id, q_num, detected_answer, classification, confidence, fill_percentage, bubble_scores_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const insGr = db.prepare(
      `INSERT INTO grading_results (id, submission_id, q_num, q_type, section, expected_answer, earned, max_points, status, requires_review)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );

    for (const r of graded.results) {
      insResp.run(`${subId}-r${r.q}`, subId, r.q, r.detected ?? null, r.omrStatus || r.classification, r.confidence, r.fill_percentage, JSON.stringify(r.bubble_scores || {}));
      insGr.run(`${subId}-g${r.q}`, subId, r.q, r.type, r.section || "General", String(r.expected || ""), r.earned, r.points, r.status, r.requiresReview ? 1 : 0);
    }

    db.prepare("UPDATE uploaded_sheets SET status = 'completed', submission_id = ?, annotated_path = ?, processed_at = ? WHERE id = ?").run(
      subId,
      annotatedPath,
      now,
      sheet.id
    );
    trackUsage(db, orgId, "sheets_processed", 1);
    db.exec("COMMIT;");
  } catch (err) {
    db.exec("ROLLBACK;");
    throw err;
  }

  return { ok: true, submissionId: subId };
}

async function processBatch(batchId, orgId, userId) {
  if (activeBatchRuns.has(batchId)) return;
  activeBatchRuns.add(batchId);
  const db = getDb();

  try {
    const batch = db.prepare("SELECT * FROM upload_batches WHERE id = ? AND organization_id = ?").get(batchId, orgId);
    if (!batch) return;
    const exam = db.prepare("SELECT * FROM examinations WHERE id = ?").get(batch.exam_id);
    const templates = db.prepare("SELECT * FROM omr_templates WHERE organization_id = ? OR organization_id = 'org-default'").all().map((t) => ({
      id: t.id,
      template_id: t.id,
      name: t.name,
      question_count: t.question_count,
      options: safeJson(t.options_json, ["A", "B", "C", "D"]),
      calibration: safeJson(t.calibration_json, {}),
    }));
    const tpl = templates.find((t) => t.id === (batch.template_id || exam.omr_template_id)) || templates[0];
    const keyRows = db
      .prepare("SELECT q_num AS q, q_type AS type, section, expected_answer AS answer, points, keywords, rubric_json, partial_credit FROM questions WHERE exam_id = ? ORDER BY q_num ASC")
      .all(exam.id)
      .map((q) => ({ ...q, partialCredit: Boolean(q.partial_credit), rubric: safeJson(q.rubric_json, []) }));

    const pending = db.prepare("SELECT * FROM uploaded_sheets WHERE batch_id = ? AND status = 'queued' ORDER BY created_at ASC").all(batchId);

    const CONCURRENCY = Math.max(1, Math.min(4, Number(process.env.BATCH_CONCURRENCY) || 2));
    let idx = 0;

    async function worker() {
      while (idx < pending.length) {
        const sheet = pending[idx++];
        db.prepare("UPDATE uploaded_sheets SET status = 'processing', error_message = NULL WHERE id = ?").run(sheet.id);
        try {
          await processSingleSheet(sheet, batch, exam, tpl, templates, keyRows, userId);
        } catch (err) {
          db.prepare("UPDATE uploaded_sheets SET status = 'failed', error_message = ?, processed_at = ? WHERE id = ?").run(
            err.message || "Processing failed",
            new Date().toISOString(),
            sheet.id
          );
        }
        // Update batch counters after each sheet
        const counts = db
          .prepare(
            `SELECT
              SUM(CASE WHEN status IN ('completed', 'duplicate') THEN 1 ELSE 0 END) AS done_cnt,
              SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS fail_cnt
             FROM uploaded_sheets WHERE batch_id = ?`
          )
          .get(batchId);
        db.prepare("UPDATE upload_batches SET processed_sheets = ?, failed_sheets = ? WHERE id = ?").run(
          counts.done_cnt || 0,
          counts.fail_cnt || 0,
          batchId
        );
      }
    }

    await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));

    const finalCounts = db
      .prepare(
        `SELECT
          SUM(CASE WHEN status IN ('completed', 'duplicate') THEN 1 ELSE 0 END) AS done_cnt,
          SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS fail_cnt
         FROM uploaded_sheets WHERE batch_id = ?`
      )
      .get(batchId);
    const finalStatus = (finalCounts.fail_cnt || 0) > 0 && (finalCounts.done_cnt || 0) === 0 ? "failed" : (finalCounts.fail_cnt || 0) > 0 ? "completed_with_errors" : "completed";
    db.prepare("UPDATE upload_batches SET status = ?, completed_at = ? WHERE id = ?").run(finalStatus, new Date().toISOString(), batchId);
  } finally {
    activeBatchRuns.delete(batchId);
  }
}

function retryFailedInBatch(batchId, orgId, userId) {
  const db = getDb();
  const batch = db.prepare("SELECT * FROM upload_batches WHERE id = ? AND organization_id = ?").get(batchId, orgId);
  if (!batch) {
    const err = new Error("Batch not found");
    err.status = 404;
    throw err;
  }
  const info = db.prepare("UPDATE uploaded_sheets SET status = 'queued', error_message = NULL WHERE batch_id = ? AND status = 'failed'").run(batchId);
  db.prepare("UPDATE upload_batches SET status = 'processing', completed_at = NULL WHERE id = ?").run(batchId);
  if (info.changes > 0) {
    setImmediate(() => processBatch(batchId, orgId, userId));
  }
  return { retried: info.changes };
}

module.exports = {
  createBatchAndEnqueue,
  processBatch,
  retryFailedInBatch,
  getOrgUploadDir,
};
