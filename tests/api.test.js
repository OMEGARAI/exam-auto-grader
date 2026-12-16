const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { createApp } = require("../server");
const { gradeSubmission } = require("../src/grading");
const { hashPassword, verifyPassword, verifyUploadMagicBytes } = require("../src/security");

let server;
let baseUrl;
let tempDbPath;

async function loginAs(username, password) {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password }),
  });
  assert.equal(res.status, 200);
  const cookie = res.headers.get("set-cookie").split(";")[0];
  const data = await res.json();
  return { cookie, csrf: data.csrfToken, user: data.user };
}

describe("Exam Auto-Grader Pro — Security, SQLite, Grading & API Suite", () => {
  before(async () => {
    tempDbPath = path.join(os.tmpdir(), `eag_test_${Date.now()}.db`);
    const app = await createApp({ dbPath: tempDbPath, rateLimitMax: 2000 });
    await new Promise((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    for (const suffix of ["", "-wal", "-shm"]) {
      const f = tempDbPath + suffix;
      if (fs.existsSync(f)) {
        try { fs.unlinkSync(f); } catch {}
      }
    }
  });

  it("hashes and verifies passwords with scrypt + rejects invalid magic-byte uploads", () => {
    const h = hashPassword("SecretPass123");
    assert.ok(h.startsWith("scrypt$"));
    assert.equal(verifyPassword("SecretPass123", h), true);
    assert.equal(verifyPassword("WrongPass", h), false);

    assert.equal(verifyUploadMagicBytes(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d]), "a.png").valid, true);
    assert.equal(verifyUploadMagicBytes(Buffer.from([0xff, 0xd8, 0xff, 0xe0]), "a.jpg").valid, true);
    assert.equal(verifyUploadMagicBytes(Buffer.from("%PDF-1.7"), "a.pdf").valid, true);
    assert.equal(verifyUploadMagicBytes(Buffer.from("<script>alert(1)</script>"), "fake.png").valid, false);
  });

  it("blocks static exposure of data/db.json and server.js + enforces 401 on unauthenticated API calls", async () => {
    const rDb = await fetch(`${baseUrl}/data/db.json`);
    assert.equal(rDb.status, 404);
    const rSrv = await fetch(`${baseUrl}/server.js`);
    assert.equal(rSrv.status, 404);

    const rKeys = await fetch(`${baseUrl}/api/keys`);
    assert.equal(rKeys.status, 401);
    const rSubs = await fetch(`${baseUrl}/api/submissions`);
    assert.equal(rSubs.status, 401);
  });

  it("migrates legacy data/db.json keys & enforces CSRF and RBAC", async () => {
    const teacher = await loginAs("teacher", "Teacher@1234");
    const keysRes = await fetch(`${baseUrl}/api/keys`, { headers: { Cookie: teacher.cookie } });
    assert.equal(keysRes.status, 200);
    const keys = await keysRes.json();
    assert.ok(keys.some((k) => k.id === "general-science-101"));

    // Mutating request without CSRF token must fail with 403
    const noCsrf = await fetch(`${baseUrl}/api/keys`, {
      method: "POST",
      headers: { Cookie: teacher.cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Fail", questions: [{ q: 1, type: "mcq", answer: "A", points: 1 }] }),
    });
    assert.equal(noCsrf.status, 403);

    // Teacher cannot access admin-only audit-logs or backup (403)
    const auditForbidden = await fetch(`${baseUrl}/api/audit-logs`, { headers: { Cookie: teacher.cookie } });
    assert.equal(auditForbidden.status, 403);

    // Admin can access audit logs & trigger backup
    const admin = await loginAs("admin", "Admin@1234");
    const auditOk = await fetch(`${baseUrl}/api/audit-logs`, { headers: { Cookie: admin.cookie } });
    assert.equal(auditOk.status, 200);
  });

  it("computes MCQ, negative marking, short-answer keywords, descriptive rubrics, and uncertain OMR flags accurately", () => {
    const key = [
      { q: 1, type: "mcq", answer: "B", points: 2 },
      { q: 2, type: "mcq", answer: "A", points: 2 },
      { q: 3, type: "mcq", answer: "C", points: 2 },
      { q: 4, type: "mcq", answer: "D", points: 2 },
      { q: 5, type: "short", answer: "Photosynthesis", points: 2, keywords: "photosynthesis, chlorophyll" },
      {
        q: 6,
        type: "descriptive",
        answer: "Mitosis creates two identical cells",
        points: 4,
        rubric: [
          { criterion: "Two cells", keywords: "two, diploid", points: 2 },
          { criterion: "Identical DNA", keywords: "identical, clone", points: 2 },
        ],
      },
    ];
    const responses = [
      { q: 1, detected: "B", classification: "ANSWERED", confidence: 96 },      // +2
      { q: 2, detected: "C", classification: "ANSWERED", confidence: 92 },      // -0.5 (wrong)
      { q: 3, detected: null, classification: "BLANK", confidence: 98 },        // 0 (blank, no penalty)
      { q: 4, detected: "D", classification: "AMBIGUOUS", confidence: 40 },     // 0 + requiresReview=true
      { q: 5, detected: "Chlorophyll absorbs light for photosynthesis", classification: "ANSWERED", confidence: 90 }, // +2
      { q: 6, detected: "Produces two genetically identical daughter cells", classification: "ANSWERED", confidence: 88 }, // +4
    ];

    const out = gradeSubmission(responses, key, { negativeMarking: 0.5, passThreshold: 50 });
    assert.equal(out.summary.total, 14);
    assert.equal(out.summary.earned, 7.5);
    assert.equal(out.summary.uncertaintyCount, 2); // Q4 ambiguous + Q6 descriptive requiresReview
    assert.equal(out.results[3].status, "uncertain");
    assert.equal(out.results[3].requiresReview, true);
  });

  it("persists bulk submissions, manual overrides with audit trail, and computes real analytics", async () => {
    const teacher = await loginAs("teacher", "Teacher@1234");
    const bulkRes = await fetch(`${baseUrl}/api/submissions/bulk`, {
      method: "POST",
      headers: { Cookie: teacher.cookie, "x-csrf-token": teacher.csrf, "Content-Type": "application/json" },
      body: JSON.stringify({
        submissions: [
          {
            examId: "general-science-101",
            studentName: "Alice",
            studentId: "S-101",
            earned: 7,
            total: 10,
            percentage: 70,
            grade: "C",
            passed: true,
            results: [
              { q: 1, type: "mcq", expected: "B", detected: "B", earned: 1, points: 1, status: "correct" },
              { q: 2, type: "mcq", expected: "D", detected: "A", earned: 0, points: 1, status: "wrong" },
            ],
          },
        ],
      }),
    });
    assert.equal(bulkRes.status, 201);
    const bulkData = await bulkRes.json();
    const subId = bulkData.entries[0].id;

    // Apply manual override on Q2 -> correct
    const ovrRes = await fetch(`${baseUrl}/api/submissions/${subId}/override`, {
      method: "POST",
      headers: { Cookie: teacher.cookie, "x-csrf-token": teacher.csrf, "Content-Type": "application/json" },
      body: JSON.stringify({ q: 2, newDetected: "D", newStatus: "correct", reason: "Re-checked pencil mark" }),
    });
    assert.equal(ovrRes.status, 200);
    const ovr = await ovrRes.json();
    assert.equal(ovr.earned, 2);
    assert.equal(ovr.percentage, 100);

    // Fetch submission detail and verify override audit record exists
    const detail = await (await fetch(`${baseUrl}/api/submissions/${subId}`, { headers: { Cookie: teacher.cookie } })).json();
    assert.equal(detail.overrides.length, 1);
    assert.equal(detail.overrides[0].reason, "Re-checked pencil mark");

    // Verify analytics reflect persisted submission
    const ana = await (await fetch(`${baseUrl}/api/analytics`, { headers: { Cookie: teacher.cookie } })).json();
    assert.equal(ana.count, 1);
    assert.equal(ana.avgPct, 100);
    assert.equal(ana.itemAnalysis.length, 2);
  });

  it("rejects spoofed image upload on /api/omr/analyze", async () => {
    const teacher = await loginAs("teacher", "Teacher@1234");
    const fd = new FormData();
    fd.append("file", new Blob([Buffer.from("not-an-image")], { type: "image/png" }), "spoof.png");
    const r = await fetch(`${baseUrl}/api/omr/analyze`, {
      method: "POST",
      headers: { Cookie: teacher.cookie, "x-csrf-token": teacher.csrf },
      body: fd,
    });
    assert.equal(r.status, 400);
  });

  it("enforces strict multi-tenant isolation, review queue workflow, and Excel/PDF/CSV exports", async () => {
    const teacherA = await loginAs("teacher", "Teacher@1234");

    // Save a submission with uncertainty in Org A -> enters pending_review
    const subRes = await fetch(`${baseUrl}/api/submissions`, {
      method: "POST",
      headers: { Cookie: teacherA.cookie, "x-csrf-token": teacherA.csrf, "Content-Type": "application/json" },
      body: JSON.stringify({
        examId: "general-science-101",
        studentName: "OrgA Student",
        studentId: "A-99",
        earned: 4,
        total: 5,
        percentage: 80,
        grade: "B",
        passed: true,
        uncertaintyCount: 1,
        results: [
          { q: 1, section: "Sec1", type: "mcq", expected: "B", detected: "B", earned: 1, points: 1, status: "correct" },
          { q: 2, section: "Sec1", type: "mcq", expected: "D", detected: "D", earned: 0, points: 1, status: "uncertain", requiresReview: true },
        ],
      }),
    });
    assert.equal(subRes.status, 201);
    const subA = await subRes.json();
    assert.equal(subA.reviewStatus, "pending_review");

    // Register isolated Organization B
    const regRes = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        organizationName: "Isolated Org B",
        fullName: "Admin B",
        username: "orgb_admin",
        email: "b@org.local",
        password: "PasswordB123",
      }),
    });
    assert.equal(regRes.status, 201);
    const cookieB = regRes.headers.get("set-cookie").split(";")[0];
    const regData = await regRes.json();

    // Org B must NOT see Org A's exams, submissions, or submission details
    const orgBKeys = await (await fetch(`${baseUrl}/api/keys`, { headers: { Cookie: cookieB } })).json();
    assert.equal(orgBKeys.length, 0);
    const orgBSubs = await (await fetch(`${baseUrl}/api/submissions`, { headers: { Cookie: cookieB } })).json();
    assert.equal(orgBSubs.length, 0);
    const crossDetail = await fetch(`${baseUrl}/api/submissions/${subA.id}`, { headers: { Cookie: cookieB } });
    assert.equal(crossDetail.status, 404);

    // Org B cannot delete Org A's exam
    const crossDel = await fetch(`${baseUrl}/api/keys/general-science-101`, {
      method: "DELETE",
      headers: { Cookie: cookieB, "x-csrf-token": regData.csrfToken },
    });
    assert.ok([400, 403, 404].includes(crossDel.status));

    // Org A approves review + exports CSV, Excel (.xlsx), and PDF
    const appRes = await fetch(`${baseUrl}/api/submissions/${subA.id}/approve-review`, {
      method: "POST",
      headers: { Cookie: teacherA.cookie, "x-csrf-token": teacherA.csrf },
    });
    assert.equal(appRes.status, 200);

    const csvR = await fetch(`${baseUrl}/api/exports/csv`, { headers: { Cookie: teacherA.cookie } });
    assert.equal(csvR.status, 200);
    assert.ok((await csvR.text()).includes("OrgA Student"));

    const xlsxR = await fetch(`${baseUrl}/api/exports/xlsx`, { headers: { Cookie: teacherA.cookie } });
    assert.equal(xlsxR.status, 200);
    const xlsxBuf = Buffer.from(await xlsxR.arrayBuffer());
    assert.equal(xlsxBuf.subarray(0, 2).toString("ascii"), "PK"); // valid ZIP/XLSX
    const ExcelJS = require("exceljs");
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(xlsxBuf);
    assert.ok(wb.getWorksheet("Student Rankings"));

    const pdfR = await fetch(`${baseUrl}/api/exports/pdf`, { headers: { Cookie: teacherA.cookie } });
    assert.equal(pdfR.status, 200);
    const pdfBuf = Buffer.from(await pdfR.arrayBuffer());
    assert.equal(pdfBuf.subarray(0, 4).toString("ascii"), "%PDF");
  });

  it("neutralizes Excel formula payloads in .xlsx exports and returns 404 for unknown batch IDs", async () => {
    const teacher = await loginAs("teacher", "Teacher@1234");
    const subRes = await fetch(`${baseUrl}/api/submissions`, {
      method: "POST",
      headers: { Cookie: teacher.cookie, "x-csrf-token": teacher.csrf, "Content-Type": "application/json" },
      body: JSON.stringify({
        examId: "general-science-101",
        studentName: "=CMD('calc')",
        studentId: "+123",
        earned: 2,
        total: 2,
        percentage: 100,
        grade: "A",
        passed: true,
        results: [{ q: 1, section: "Sec1", type: "mcq", expected: "B", detected: "B", earned: 2, points: 2, status: "correct" }],
      }),
    });
    assert.equal(subRes.status, 201);

    const xlsxR = await fetch(`${baseUrl}/api/exports/xlsx`, { headers: { Cookie: teacher.cookie } });
    assert.equal(xlsxR.status, 200);
    const ExcelJS = require("exceljs");
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(Buffer.from(await xlsxR.arrayBuffer()));
    const ws = wb.getWorksheet("Student Rankings");
    const values = [];
    ws.eachRow((row) => values.push(row.values));
    const formulaRow = values.find((v) => String(v[2] || "").includes("CMD"));
    assert.ok(formulaRow, "Expected student row in Excel worksheet");
    assert.equal(formulaRow[2], "'=CMD('calc')");
    assert.equal(formulaRow[3], "'+123");

    const missingBatch = await fetch(`${baseUrl}/api/batches/does-not-exist-999`, {
      headers: { Cookie: teacher.cookie },
    });
    assert.equal(missingBatch.status, 404);
  });
});
