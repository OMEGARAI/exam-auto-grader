/**
 * Consolidated Export Centre (Excel .xlsx, CSV, PDF)
 * Uses real SQLite-persisted submissions, rankings, section scores, and item analysis.
 */

const ExcelJS = require("exceljs");
const PDFDocument = require("pdfkit");

function safeExcelText(val) {
  const s = String(val ?? "");
  return /^[=+\-@]/.test(s) ? "'" + s : s;
}

function csvCell(val) {
  let s = String(val ?? "");
  if (/^[=+\-@]/.test(s)) s = "'" + s;
  return `"${s.replace(/"/g, '""')}"`;
}

async function computeRankedSubmissions(db, orgId, examId) {
  const clauses = ["s.organization_id = ?"];
  const params = [orgId];
  if (examId) {
    clauses.push("s.exam_id = ?");
    params.push(examId);
  }
  const rows = await db.all(
    `SELECT s.*, e.name AS exam_name
     FROM submissions s
     LEFT JOIN examinations e ON e.id = s.exam_id
     WHERE ${clauses.join(" AND ")}
     ORDER BY s.earned DESC, s.percentage DESC, s.graded_at ASC`,
    ...params
  );

  // Assign dense/competition rank within exam
  let prevScore = null;
  let currentRank = 0;
  return rows.map((r, idx) => {
    const key = `${r.exam_id}:${r.earned}`;
    if (key !== prevScore) {
      currentRank = idx + 1;
      prevScore = key;
    }
    return { ...r, rank: currentRank, passed: Boolean(r.passed) };
  });
}

async function buildCsvBuffer(db, orgId, examId) {
  const rows = await computeRankedSubmissions(db, orgId, examId);
  const header = [
    "Rank",
    "Student Name",
    "Roll ID",
    "Exam",
    "Set",
    "Score",
    "Max Marks",
    "Percentage",
    "Grade",
    "Result",
    "Correct",
    "Incorrect",
    "Blank",
    "Uncertain",
    "Review Status",
    "Graded At",
  ]
    .map(csvCell)
    .join(",");

  const body = rows.map((s) =>
    [
      s.rank,
      s.student_name,
      s.student_roll,
      s.exam_name || "Exam",
      s.set_code || "-",
      s.earned,
      s.total,
      s.percentage,
      s.grade,
      s.passed ? "PASS" : "FAIL",
      s.correct_count ?? 0,
      s.incorrect_count ?? 0,
      s.blank_count ?? 0,
      s.uncertainty_count ?? 0,
      s.review_status || "approved",
      s.graded_at,
    ]
      .map(csvCell)
      .join(",")
  );
  return Buffer.from([header, ...body].join("\n"), "utf8");
}

async function buildExcelBuffer(db, orgId, examId, analytics) {
  const wb = new ExcelJS.Workbook();
  wb.creator = "Exam Auto-Grader SaaS";
  wb.created = new Date();

  const org = await db.get("SELECT name FROM organizations WHERE id = ?", orgId);
  const rows = await computeRankedSubmissions(db, orgId, examId);

  // Sheet 1: Executive Summary
  const sumSheet = wb.addWorksheet("Summary");
  sumSheet.columns = [
    { header: "Metric", key: "metric", width: 28 },
    { header: "Value", key: "value", width: 28 },
  ];
  sumSheet.addRows([
    { metric: "Organization", value: org?.name || "Organization" },
    { metric: "Total Evaluated", value: analytics.count },
    { metric: "Mean Score %", value: `${analytics.avgPct}%` },
    { metric: "Median Score %", value: `${analytics.medianPct}%` },
    { metric: "Highest Score %", value: `${analytics.highPct}%` },
    { metric: "Lowest Score %", value: `${analytics.lowPct}%` },
    { metric: "Pass Rate %", value: `${analytics.passRate}%` },
    { metric: "Pending Manual Reviews", value: analytics.pendingReviewCount ?? 0 },
  ]);
  sumSheet.getRow(1).font = { bold: true };

  // Sheet 2: Rankings & Student Results
  const resSheet = wb.addWorksheet("Student Rankings");
  resSheet.columns = [
    { header: "Rank", key: "rank", width: 8 },
    { header: "Student Name", key: "name", width: 24 },
    { header: "Roll ID", key: "roll", width: 16 },
    { header: "Exam", key: "exam", width: 26 },
    { header: "Score", key: "earned", width: 10 },
    { header: "Max", key: "total", width: 10 },
    { header: "%", key: "pct", width: 10 },
    { header: "Grade", key: "grade", width: 8 },
    { header: "Result", key: "result", width: 10 },
    { header: "Correct", key: "correct", width: 10 },
    { header: "Incorrect", key: "wrong", width: 10 },
    { header: "Blank", key: "blank", width: 10 },
    { header: "Review", key: "review", width: 16 },
  ];
  resSheet.getRow(1).font = { bold: true };
  rows.forEach((s) => {
    resSheet.addRow({
      rank: s.rank,
      name: safeExcelText(s.student_name),
      roll: safeExcelText(s.student_roll),
      exam: safeExcelText(s.exam_name || "Exam"),
      earned: s.earned,
      total: s.total,
      pct: s.percentage,
      grade: s.grade,
      result: s.passed ? "PASS" : "FAIL",
      correct: s.correct_count ?? 0,
      wrong: s.incorrect_count ?? 0,
      blank: s.blank_count ?? 0,
      review: s.review_status || "approved",
    });
  });

  // Sheet 3: Question Item Analysis
  const itemSheet = wb.addWorksheet("Item Analysis");
  itemSheet.columns = [
    { header: "Q#", key: "q", width: 8 },
    { header: "Type", key: "type", width: 10 },
    { header: "Accuracy %", key: "acc", width: 14 },
    { header: "Correct", key: "c", width: 10 },
    { header: "Wrong", key: "w", width: 10 },
    { header: "Blank", key: "b", width: 10 },
    { header: "Uncertain", key: "u", width: 12 },
  ];
  itemSheet.getRow(1).font = { bold: true };
  (analytics.itemAnalysis || []).forEach((it) => {
    itemSheet.addRow({
      q: `Q${it.q}`,
      type: (it.type || "mcq").toUpperCase(),
      acc: it.accuracyPct,
      c: it.correct,
      w: it.wrong,
      b: it.blank,
      u: it.uncertain,
    });
  });

  return wb.xlsx.writeBuffer();
}

async function buildPdfBuffer(db, orgId, examId, analytics) {
  const org = await db.get("SELECT name FROM organizations WHERE id = ?", orgId);
  const rows = await computeRankedSubmissions(db, orgId, examId);
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 40, size: "A4" });
    const chunks = [];

    doc.on("data", (c) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    doc.fontSize(18).font("Helvetica-Bold").text(org?.name || "Exam Auto-Grader SaaS");
    doc.fontSize(12).font("Helvetica").text(`Consolidated Examination Results Report  |  Generated: ${new Date().toLocaleString()}`);
    doc.moveDown(0.8);

    doc
      .fontSize(10.5)
      .text(
        `Evaluated: ${analytics.count}   |   Mean: ${analytics.avgPct}%   |   Median: ${analytics.medianPct}%   |   High: ${analytics.highPct}%   |   Low: ${analytics.lowPct}%   |   Pass Rate: ${analytics.passRate}%`
      );
    doc.moveDown(1);

    doc.fontSize(12).font("Helvetica-Bold").text("Student Rankings");
    doc.moveDown(0.4);

    doc.fontSize(9.5).font("Helvetica-Bold");
    doc.text("Rank   Student Name                 Roll ID        Score         %     Grade   Status", { continued: false });
    doc.moveTo(40, doc.y + 2).lineTo(555, doc.y + 2).stroke();
    doc.moveDown(0.4);

    doc.font("Helvetica");
    rows.forEach((s) => {
      if (doc.y > 760) doc.addPage();
      const line = `${String(s.rank).padEnd(6)} ${String(s.student_name).slice(0, 25).padEnd(28)} ${String(s.student_roll).slice(0, 12).padEnd(14)} ${`${s.earned}/${s.total}`.padEnd(13)} ${`${s.percentage}%`.padEnd(6)} ${String(s.grade).padEnd(7)} ${s.passed ? "PASS" : "FAIL"}`;
      doc.text(line);
    });

    if ((analytics.itemAnalysis || []).length) {
      doc.addPage();
      doc.fontSize(12).font("Helvetica-Bold").text("Question-Wise Item Analysis");
      doc.moveDown(0.5);
      doc.fontSize(9.5).font("Helvetica");
      analytics.itemAnalysis.slice(0, 60).forEach((it) => {
        if (doc.y > 760) doc.addPage();
        doc.text(`Q${String(it.q).padEnd(4)} Accuracy: ${String(it.accuracyPct + "%").padEnd(6)} Correct: ${it.correct}   Wrong: ${it.wrong}   Blank: ${it.blank}   Uncertain: ${it.uncertain}`);
      });
    }

    doc.end();
  });
}

module.exports = {
  computeRankedSubmissions,
  buildCsvBuffer,
  buildExcelBuffer,
  buildPdfBuffer,
};
