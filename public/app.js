// Exam Auto-Grader SaaS — Full Multi-Tenant Frontend
// Zero unescaped innerHTML, CSRF-protected API client, Photo OMR + Groq AI Key Extraction + Review Queue + Exports

const state = {
  user: null,
  csrfToken: null,
  exams: [],
  templates: [],
  activeScan: null,
  activeBatchId: null,
  batchPollTimer: null,
  zoom: 1,
  cameraStream: null,
  tesseractWorker: null,
  overrideTargetIdx: null,
  submissions: [],
  reviewQueue: [],
  analytics: null,
  orgInfo: null,
};

const $ = (id) => document.getElementById(id);

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function showToast(msg, isError = false) {
  const t = $("toast");
  t.textContent = msg;
  t.style.borderColor = isError ? "var(--red)" : "var(--primary)";
  t.classList.remove("hidden");
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => t.classList.add("hidden"), 3600);
}

async function apiFetch(url, options = {}) {
  const opts = { ...options, credentials: "same-origin" };
  opts.headers = { ...(options.headers || {}) };

  const method = (opts.method || "GET").toUpperCase();
  if (!["GET", "HEAD", "OPTIONS"].includes(method) && state.csrfToken) {
    opts.headers["x-csrf-token"] = state.csrfToken;
  }
  if (opts.body && typeof opts.body === "object" && !(opts.body instanceof FormData)) {
    opts.headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(opts.body);
  }

  const res = await fetch(url, opts);
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = { error: text };
  }

  if (res.status === 401 && !url.includes("/api/auth/login") && !url.includes("/api/auth/register")) {
    $("authModal").classList.remove("hidden");
    throw new Error(data.error || "Session expired — please sign in");
  }
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

// ==================== INIT & AUTH ====================
async function init() {
  bindEvents();
  await checkServiceHealth();
  try {
    const me = await fetch("/api/auth/me", { credentials: "same-origin" });
    if (me.ok) {
      const data = await me.json();
      await onAuthenticated(data.user, data.csrfToken);
    } else {
      $("authModal").classList.remove("hidden");
    }
  } catch {
    $("authModal").classList.remove("hidden");
  }
}

async function checkServiceHealth() {
  try {
    const h = await fetch("/api/health").then((r) => r.json());
    const pill = $("serviceStatusBadge");
    if (h.omrServiceOnline) {
      pill.textContent = "OpenCV OMR Online";
      pill.className = "status-pill done";
    } else {
      pill.textContent = "OMR Service Offline";
      pill.className = "status-pill warn";
    }
    const gp = $("groqStatusBadge");
    if (h.groqConfigured) {
      gp.textContent = `Groq AI Ready (${h.groqModel})`;
      gp.className = "status-pill done";
    } else {
      gp.textContent = "Groq AI Not Configured";
      gp.className = "status-pill";
    }
  } catch {
    $("serviceStatusBadge").textContent = "Server Disconnected";
  }
}

async function onAuthenticated(user, csrfToken) {
  state.user = user;
  state.csrfToken = csrfToken;
  $("authModal").classList.add("hidden");
  $("userBadge").textContent = `${user.fullName} (${user.role})`;
  $("userBadge").classList.remove("hidden");
  $("btnLogout").classList.remove("hidden");
  $("orgHeaderLabel").textContent = `${user.organizationName || "Organization"} • Multi-Tenant OMR SaaS`;

  await Promise.all([loadExamsAndTemplates(), refreshDashboardAndGradebook(), refreshReviewQueue(), refreshBatches()]);
  loadSettingsAndOrg();
}

function bindEvents() {
  // Auth Modal Tabs
  $("tabBtnSignIn").addEventListener("click", () => {
    $("signInPane").classList.remove("hidden");
    $("registerPane").classList.add("hidden");
    $("tabBtnSignIn").classList.add("btn-primary");
    $("tabBtnRegister").classList.remove("btn-primary");
  });
  $("tabBtnRegister").addEventListener("click", () => {
    $("registerPane").classList.remove("hidden");
    $("signInPane").classList.add("hidden");
    $("tabBtnRegister").classList.add("btn-primary");
    $("tabBtnSignIn").classList.remove("btn-primary");
  });

  const doLogin = async (username, password) => {
    $("loginError").classList.add("hidden");
    try {
      const data = await apiFetch("/api/auth/login", { method: "POST", body: { username, password } });
      await onAuthenticated(data.user, data.csrfToken);
      showToast(`Signed in as ${data.user.fullName}`);
    } catch (err) {
      $("loginError").textContent = err.message;
      $("loginError").classList.remove("hidden");
    }
  };

  $("btnQuickTeacher").addEventListener("click", () => doLogin("teacher", "Teacher@1234"));
  $("btnQuickAdmin").addEventListener("click", () => doLogin("admin", "Admin@1234"));
  $("loginForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    await doLogin($("loginUsername").value.trim(), $("loginPassword").value);
  });

  $("registerForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    $("registerError").classList.add("hidden");
    try {
      const data = await apiFetch("/api/auth/register", {
        method: "POST",
        body: {
          organizationName: $("regOrgName").value.trim(),
          fullName: $("regFullName").value.trim(),
          username: $("regUsername").value.trim(),
          email: $("regEmail").value.trim(),
          password: $("regPassword").value,
        },
      });
      await onAuthenticated(data.user, data.csrfToken);
      showToast(`Organization "${data.user.organizationName}" created!`);
    } catch (err) {
      $("registerError").textContent = err.message;
      $("registerError").classList.remove("hidden");
    }
  });

  $("btnLogout").addEventListener("click", async () => {
    await apiFetch("/api/auth/logout", { method: "POST" }).catch(() => {});
    state.user = null;
    state.csrfToken = null;
    $("userBadge").classList.add("hidden");
    $("btnLogout").classList.add("hidden");
    $("authModal").classList.remove("hidden");
  });

  // Navigation
  $("btnToggleNav").addEventListener("click", () => $("sideNav").classList.toggle("open"));
  document.querySelectorAll(".nav-item").forEach((btn) => {
    btn.addEventListener("click", () => {
      switchView(btn.dataset.view);
      $("sideNav").classList.remove("open");
    });
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      $("overridePopover").classList.add("hidden");
      $("detailModal").classList.add("hidden");
      $("printOmrModal").classList.add("hidden");
    }
  });

  // Scanner inputs
  $("scanFileInput").addEventListener("change", (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = "";
    if (files.length === 1) handleSingleUpload(files[0]);
    else if (files.length > 1) uploadBulkBatch(files);
  });

  const dz = $("dropZone");
  ["dragenter", "dragover"].forEach((ev) =>
    dz.addEventListener(ev, (e) => {
      e.preventDefault();
      dz.classList.add("drag-over");
    })
  );
  ["dragleave", "drop"].forEach((ev) =>
    dz.addEventListener(ev, (e) => {
      e.preventDefault();
      dz.classList.remove("drag-over");
    })
  );
  dz.addEventListener("drop", (e) => {
    const files = Array.from(e.dataTransfer.files || []);
    if (files.length === 1) handleSingleUpload(files[0]);
    else if (files.length > 1) uploadBulkBatch(files);
  });

  $("scanModeSelect").addEventListener("change", (e) => {
    $("tplSelectWrap").classList.toggle("hidden", e.target.value !== "omr");
  });
  $("scanExamSelect").addEventListener("change", (e) => {
    const ex = state.exams.find((x) => x.id === e.target.value);
    if (ex?.omrTemplateId && state.templates.some((t) => t.id === ex.omrTemplateId)) {
      $("scanTemplateSelect").value = ex.omrTemplateId;
    }
  });

  $("btnOpenCamera").addEventListener("click", openCamera);
  $("btnCloseCamera").addEventListener("click", closeCamera);
  $("btnCapturePhoto").addEventListener("click", captureCameraPhoto);

  $("btnSampleOmr").addEventListener("click", () => generateAndAnalyzeSample(false));
  $("btnHeroDemo").addEventListener("click", () => generateAndAnalyzeSample(false));
  $("btnSampleTiltedOmr").addEventListener("click", () => generateAndAnalyzeSample(true));
  $("btnPrintOmrSheet").addEventListener("click", openPrintableOmrModal);

  $("layerModeSelect").addEventListener("change", refreshStageImageLayer);
  $("chkShowOverlay").addEventListener("change", drawOmrOverlay);
  $("chkShowExpected").addEventListener("change", drawOmrOverlay);
  $("overlayOpacity").addEventListener("input", drawOmrOverlay);
  $("btnZoomIn").addEventListener("click", () => setZoom(state.zoom + 0.15));
  $("btnZoomOut").addEventListener("click", () => setZoom(state.zoom - 0.15));
  $("btnRegrade").addEventListener("click", () => {
    if (state.activeScan?.file) handleSingleUpload(state.activeScan.file);
  });

  $("overlayCanvas").addEventListener("click", onOverlayClick);
  $("overridePopover").querySelectorAll("button[data-status]").forEach((btn) => {
    btn.addEventListener("click", () => applyManualOverride(btn.dataset.status));
  });

  $("btnSaveSubmission").addEventListener("click", saveActiveSubmission);
  $("btnExportAnnotated").addEventListener("click", exportAnnotatedPng);
  $("btnExportJson").addEventListener("click", exportActiveJson);

  // Server-side Batch Upload
  $("batchFileInput").addEventListener("change", (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = "";
    if (files.length) uploadBulkBatch(files);
  });
  $("btnRefreshBatches").addEventListener("click", refreshBatches);
  $("btnRetryBatch").addEventListener("click", async () => {
    if (!state.activeBatchId) return;
    await apiFetch(`/api/batches/${state.activeBatchId}/retry`, { method: "POST" });
    showToast("Retrying failed sheets...");
    pollBatch(state.activeBatchId);
  });

  // Review Queue
  $("btnRefreshReview").addEventListener("click", refreshReviewQueue);

  // Answer Key Intelligence & Editor
  $("keyExtractInput").addEventListener("change", handleKeyFileUpload);
  $("keyExamSelect").addEventListener("change", (e) => populateKeyEditor(e.target.value));
  $("btnAddKeyQuestion").addEventListener("click", addKeyQuestionRow);
  $("btnVerifyKey").addEventListener("click", verifyCurrentKeyTable);
  $("btnNewExam").addEventListener("click", createNewExamPrompt);
  $("btnSaveExam").addEventListener("click", saveActiveExamKey);
  $("btnDeleteExam").addEventListener("click", deleteActiveExamKey);

  // OMR Calibration
  $("calTemplateSelect").addEventListener("change", (e) => populateCalibrationEditor(e.target.value));
  $("btnNewOmrTpl").addEventListener("click", createNewOmrTemplate);
  $("btnSaveOmrTpl").addEventListener("click", saveOmrTemplateCalibration);
  $("btnPreviewTemplateSheet").addEventListener("click", previewCalibrationSheet);

  // Gradebook & Exports
  $("gradebookSearch").addEventListener("input", renderGradebookTable);
  $("btnExportXlsx").addEventListener("click", () => downloadExport("xlsx"));
  $("btnExportPdf").addEventListener("click", () => downloadExport("pdf"));
  $("btnExportCsv").addEventListener("click", () => downloadExport("csv"));
  $("analyticsExamFilter").addEventListener("change", () => refreshDashboardAndGradebook());
  $("btnGroqSummary").addEventListener("click", generateGroqAnalyticsSummary);

  // Modals
  $("btnCloseDetail").addEventListener("click", () => $("detailModal").classList.add("hidden"));
  $("btnPrintDetail").addEventListener("click", () => window.print());
  $("btnCloseOmrModal").addEventListener("click", () => $("printOmrModal").classList.add("hidden"));
  $("btnPrintOmrNow").addEventListener("click", () => window.print());
  $("btnDownloadOmrPng").addEventListener("click", () => {
    const a = document.createElement("a");
    a.href = $("printableOmrImg").src;
    a.download = "standardized-omr-sheet.png";
    a.click();
  });

  // Org Settings, Team & Backups
  $("btnSaveOrg").addEventListener("click", saveOrganizationSettings);
  $("btnCreateUser").addEventListener("click", createTeamUser);
  $("btnCreateBackup").addEventListener("click", createDbBackup);
}

function switchView(viewName) {
  document.querySelectorAll(".nav-item").forEach((b) => b.classList.toggle("active", b.dataset.view === viewName));
  document.querySelectorAll(".view").forEach((v) => v.classList.toggle("active", v.id === `view-${viewName}`));
  if (["dashboard", "gradebook", "analytics"].includes(viewName)) refreshDashboardAndGradebook();
  if (viewName === "review") refreshReviewQueue();
  if (viewName === "batch") refreshBatches();
  if (viewName === "settings") loadSettingsAndOrg();
}

// ==================== EXAMS & TEMPLATES ====================
async function loadExamsAndTemplates() {
  const [exams, templates] = await Promise.all([apiFetch("/api/keys"), apiFetch("/api/templates")]);
  state.exams = exams;
  state.templates = templates;

  const populateSelect = (sel, items, includeAll = false) => {
    const prev = sel.value;
    sel.innerHTML = "";
    if (includeAll) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = "All Examinations";
      sel.appendChild(opt);
    }
    items.forEach((it) => {
      const opt = document.createElement("option");
      opt.value = it.id;
      opt.textContent = it.name;
      sel.appendChild(opt);
    });
    if (prev && items.some((x) => x.id === prev)) sel.value = prev;
  };

  populateSelect($("scanExamSelect"), exams);
  populateSelect($("keyExamSelect"), exams);
  populateSelect($("analyticsExamFilter"), exams, true);
  populateSelect($("scanTemplateSelect"), templates);
  populateSelect($("keyOmrTplSelect"), templates);
  populateSelect($("calTemplateSelect"), templates);

  if (exams.length) {
    const preferred = exams.find((x) => x.id === "raptor-prelim-200q") || exams[0];
    if (!$("scanExamSelect").value) $("scanExamSelect").value = preferred.id;
    const activeScanExam = exams.find((x) => x.id === $("scanExamSelect").value) || preferred;
    if (activeScanExam?.omrTemplateId) $("scanTemplateSelect").value = activeScanExam.omrTemplateId;
    populateKeyEditor($("keyExamSelect").value || preferred.id);
  }
  if (templates.length) populateCalibrationEditor($("calTemplateSelect").value || templates[0].id);
}

// ==================== ANSWER KEY INTELLIGENCE (PDF/IMAGE + GROQ) ====================
let editingQuestions = [];

async function handleKeyFileUpload(e) {
  const file = e.target.files?.[0];
  e.target.value = "";
  if (!file) return;

  const statusPill = $("keyExtractStatus");
  const warnBox = $("keyExtractWarnings");
  const errBox = $("keyExtractError");
  warnBox.classList.add("hidden");
  errBox.classList.add("hidden");

  statusPill.textContent = `Extracting ${file.name}...`;
  statusPill.className = "status-pill working";

  try {
    const fd = new FormData();
    fd.append("file", file);
    fd.append("useGroq", $("chkUseGroq").checked ? "true" : "false");
    if ($("keyExpectedTotal").value) fd.append("expectedTotal", $("keyExpectedTotal").value);

    const data = await apiFetch("/api/keys/extract", { method: "POST", body: fd });
    editingQuestions = (data.questions || []).map((q) => ({
      q: q.q,
      type: q.type || "mcq",
      section: q.section || "General",
      answer: q.answer || "",
      points: q.points || 1,
      keywords: q.keywords || "",
      confidence: q.confidence,
      uncertain: Boolean(q.uncertain),
      aiExtracted: Boolean(q.aiExtracted),
      adminConfirmed: false,
      reason: q.reason || "",
    }));

    if (data.positiveMarks) $("keyPassThresh").value = $("keyPassThresh").value || 60;
    if (data.negativeMarks) $("keyNegMark").value = data.negativeMarks;

    renderKeyEditorRows();

    const modeTxt = data.aiAssisted ? `Groq AI (${data.groqModel})` : "OCR + Pattern Parser";
    statusPill.textContent = `Extracted ${data.totalQuestions} Qs via ${modeTxt}${data.ocrConfidence ? ` • Conf ${data.ocrConfidence}%` : ""}`;
    statusPill.className = data.uncertainCount > 0 ? "status-pill warn" : "status-pill done";

    if (data.rawText) {
      $("keyRawTextPreview").textContent = data.rawText.slice(0, 3500);
      $("keyRawDetails").classList.remove("hidden");
    }
    if (data.groqError) {
      errBox.textContent = `Groq AI note: ${data.groqError} (fell back to deterministic OCR parser)`;
      errBox.classList.remove("hidden");
    }
    if (data.uncertainCount > 0 || (data.warnings && data.warnings.length)) {
      const warnMsgs = (data.warnings || []).slice(0, 6).join(" | ");
      warnBox.textContent = `${data.uncertainCount} uncertain/missing answer(s) require manual confirmation before publishing. ${warnMsgs}`;
      warnBox.classList.remove("hidden");
    }
    showToast(`Extracted ${data.totalQuestions} questions — review & click Approve & Publish Key`);
  } catch (err) {
    statusPill.textContent = "Extraction failed";
    statusPill.className = "status-pill warn";
    errBox.textContent = err.message;
    errBox.classList.remove("hidden");
  }
}

async function verifyCurrentKeyTable() {
  try {
    const tpl = state.templates.find((t) => t.id === $("keyOmrTplSelect").value);
    const res = await apiFetch("/api/keys/verify", {
      method: "POST",
      body: {
        questions: editingQuestions,
        expectedTotal: Number($("keyExpectedTotal").value) || editingQuestions.length,
        allowedOptions: tpl?.options || ["A", "B", "C", "D", "1", "2", "3", "4"],
      },
    });
    const warnBox = $("keyExtractWarnings");
    if (res.verified) {
      warnBox.classList.add("hidden");
      showToast(`Verified ${res.total_questions} questions — ready to publish!`);
    } else {
      warnBox.textContent = `Verification found ${res.uncertainCount} issue(s): ${(res.warnings || []).slice(0, 5).join(" | ")}`;
      warnBox.classList.remove("hidden");
    }
  } catch (err) {
    showToast(err.message, true);
  }
}

function populateKeyEditor(examId) {
  const exam = state.exams.find((e) => e.id === examId);
  if (!exam) return;
  $("keyExamName").value = exam.name;
  $("keyPassThresh").value = exam.passThreshold ?? 60;
  $("keyNegMark").value = exam.negativeMarking ?? 0;
  $("keyUnansweredMarks").value = exam.unansweredMarks ?? 0;
  $("keyMatchMode").value = exam.matchMode || "fuzzy";
  $("keyOmrTplSelect").value = exam.omrTemplateId || "std-omr-20";
  editingQuestions = JSON.parse(JSON.stringify(exam.questions || [])).map((q) => ({ ...q, adminConfirmed: true }));
  renderKeyEditorRows();
}

function renderKeyEditorRows() {
  const list = $("answerKeyList");
  list.innerHTML = "";
  editingQuestions.forEach((q, idx) => {
    const wrap = document.createElement("div");
    wrap.className = "card";
    wrap.style.padding = "8px";
    if (q.uncertain || !q.answer) wrap.style.borderColor = "var(--amber)";

    const row = document.createElement("div");
    row.className = "key-row-saas";

    const qIn = document.createElement("input");
    qIn.type = "number";
    qIn.value = q.q;
    qIn.addEventListener("change", (e) => (q.q = parseInt(e.target.value, 10) || 1));

    const tSel = document.createElement("select");
    ["mcq", "short", "descriptive"].forEach((t) => {
      const o = document.createElement("option");
      o.value = t;
      o.textContent = t.toUpperCase();
      if (q.type === t) o.selected = true;
      tSel.appendChild(o);
    });
    tSel.addEventListener("change", (e) => {
      q.type = e.target.value;
      renderKeyEditorRows();
    });

    const secIn = document.createElement("input");
    secIn.type = "text";
    secIn.value = q.section || "General";
    secIn.placeholder = "Section";
    secIn.addEventListener("input", (e) => (q.section = e.target.value));

    const aIn = document.createElement("input");
    aIn.type = "text";
    aIn.value = q.answer || "";
    aIn.placeholder = "Answer";
    aIn.addEventListener("input", (e) => {
      q.answer = e.target.value;
      q.uncertain = !e.target.value.trim();
      q.adminConfirmed = true;
    });

    const pIn = document.createElement("input");
    pIn.type = "number";
    pIn.step = "0.25";
    pIn.value = q.points;
    pIn.addEventListener("change", (e) => (q.points = parseFloat(e.target.value) || 1));

    const badge = document.createElement("span");
    if (q.uncertain || !q.answer) {
      badge.className = "badge-uncertain";
      badge.textContent = "Uncertain";
    } else if (q.aiExtracted && !q.adminConfirmed) {
      badge.className = "badge-ai";
      badge.textContent = `AI ${Math.round((q.confidence || 0.9) * 100)}%`;
    } else {
      badge.className = "badge-confirmed";
      badge.textContent = "Confirmed";
    }

    const delBtn = document.createElement("button");
    delBtn.className = "btn btn-small";
    delBtn.textContent = "×";
    delBtn.addEventListener("click", () => {
      editingQuestions.splice(idx, 1);
      renderKeyEditorRows();
    });

    row.append(qIn, tSel, secIn, aIn, pIn, badge, delBtn);
    wrap.appendChild(row);

    if (q.type !== "mcq") {
      const kw = document.createElement("input");
      kw.type = "text";
      kw.value = q.keywords || "";
      kw.placeholder = "Keywords (comma-separated)";
      kw.addEventListener("input", (e) => (q.keywords = e.target.value));
      wrap.appendChild(kw);
    }
    list.appendChild(wrap);
  });
}

function addKeyQuestionRow() {
  const nextQ = editingQuestions.length ? Math.max(...editingQuestions.map((x) => x.q)) + 1 : 1;
  editingQuestions.push({ q: nextQ, type: "mcq", section: "General", answer: "A", points: 1, keywords: "", adminConfirmed: true });
  renderKeyEditorRows();
}

async function createNewExamPrompt() {
  const name = $("keyExamName").value.trim() ? `${$("keyExamName").value.trim()} (New)` : "New Examination";
  try {
    const saved = await apiFetch("/api/keys", {
      method: "POST",
      body: {
        name,
        passThreshold: Number($("keyPassThresh").value) || 60,
        negativeMarking: Number($("keyNegMark").value) || 0,
        unansweredMarks: Number($("keyUnansweredMarks").value) || 0,
        matchMode: $("keyMatchMode").value,
        omrTemplateId: $("keyOmrTplSelect").value,
        questions: editingQuestions,
        status: "published",
      },
    });
    await loadExamsAndTemplates();
    $("keyExamSelect").value = saved.id;
    populateKeyEditor(saved.id);
    showToast(`Created & published "${saved.name}"`);
  } catch (err) {
    showToast(err.message, true);
  }
}

async function saveActiveExamKey() {
  try {
    const saved = await apiFetch("/api/keys", {
      method: "POST",
      body: {
        id: $("keyExamSelect").value,
        name: $("keyExamName").value.trim(),
        passThreshold: Number($("keyPassThresh").value) || 60,
        negativeMarking: Number($("keyNegMark").value) || 0,
        unansweredMarks: Number($("keyUnansweredMarks").value) || 0,
        matchMode: $("keyMatchMode").value,
        omrTemplateId: $("keyOmrTplSelect").value,
        questions: editingQuestions,
        status: "published",
      },
    });
    await loadExamsAndTemplates();
    $("keyExamSelect").value = saved.id;
    populateKeyEditor(saved.id);
    showToast("Answer key verified & published!");
  } catch (err) {
    showToast(err.message, true);
  }
}

async function deleteActiveExamKey() {
  try {
    await apiFetch(`/api/keys/${$("keyExamSelect").value}`, { method: "DELETE" });
    await loadExamsAndTemplates();
    showToast("Examination deleted");
  } catch (err) {
    showToast(err.message, true);
  }
}

// ==================== PHOTO OMR SCANNER ====================
async function handleSingleUpload(file) {
  if (!file) return;
  closeCamera();
  $("overridePopover").classList.add("hidden");
  $("emptyStage").classList.add("hidden");
  $("sheetWrapper").classList.remove("hidden");

  const originalUrl = file.type === "application/pdf" ? null : URL.createObjectURL(file);
  if (state.activeScan?.originalUrl?.startsWith("blob:")) URL.revokeObjectURL(state.activeScan.originalUrl);

  const mode = $("scanModeSelect").value;
  setScanStatus(`Analyzing ${file.name}...`, "working");

  try {
    if (mode === "omr") {
      const fd = new FormData();
      fd.append("file", file);
      fd.append("examId", $("scanExamSelect").value);
      fd.append("templateId", $("scanTemplateSelect").value);

      const data = await apiFetch("/api/omr/analyze", { method: "POST", body: fd });
      const results =
        data.grading?.results ||
        data.questions.map((q) => ({ ...q, expected: "-", earned: 0, points: 1, status: q.status === "BLANK" ? "blank" : "correct" }));
      const summary = data.grading?.summary || computeClientSummary(results);

      state.activeScan = {
        file,
        name: file.name,
        originalUrl: originalUrl || data.warped_image,
        warpedUrl: data.warped_image,
        preprocessedUrl: data.preprocessed_image,
        omrData: data,
        results,
        summary,
        imageHash: data.imageHash,
        duplicateOf: data.duplicateOf,
        savedSubmissionId: null,
      };
      if (data.detected_set_code) $("studentSetInput").value = data.detected_set_code;
    } else {
      const ocrOut = await runPersistentTesseract(file);
      const exam = state.exams.find((e) => e.id === $("scanExamSelect").value) || state.exams[0];
      const results = gradeOcrLines(ocrOut.lines, exam);
      const summary = computeClientSummary(results, exam?.passThreshold);

      if (ocrOut.studentName) $("studentNameInput").value = ocrOut.studentName;
      if (ocrOut.studentRoll) $("studentRollInput").value = ocrOut.studentRoll;

      state.activeScan = {
        file,
        name: file.name,
        originalUrl: originalUrl || "",
        warpedUrl: originalUrl || "",
        preprocessedUrl: originalUrl || "",
        omrData: { alignment_method: "tesseract_ocr", diagnostics: { processing_ms: ocrOut.ms, uncertainty_count: 0 } },
        results,
        summary,
        imageHash: null,
        duplicateOf: null,
        savedSubmissionId: null,
      };
    }

    refreshStageImageLayer();
    renderActiveScanPanels();
    setScanStatus("Analysis complete", "done");
  } catch (err) {
    setScanStatus(err.message, "warn");
    showToast(err.message, true);
  }
}

function refreshStageImageLayer() {
  const scan = state.activeScan;
  if (!scan) return;
  const layer = $("layerModeSelect").value;
  const src = layer === "preprocessed" ? scan.preprocessedUrl : layer === "original" ? scan.originalUrl : scan.warpedUrl;

  const img = $("sheetImage");
  img.onload = () => {
    $("overlayCanvas").width = img.naturalWidth;
    $("overlayCanvas").height = img.naturalHeight;
    drawOmrOverlay();
  };
  img.src = src;
}

function renderActiveScanPanels() {
  const scan = state.activeScan;
  if (!scan) return;

  $("btnRegrade").disabled = false;
  $("btnSaveSubmission").disabled = false;
  $("btnExportAnnotated").disabled = false;
  $("btnExportJson").disabled = false;

  if (scan.duplicateOf) {
    $("duplicateWarn").textContent = `Duplicate scan detected! Already graded for "${scan.duplicateOf.student_name}" at ${new Date(scan.duplicateOf.graded_at).toLocaleString()}.`;
    $("duplicateWarn").classList.remove("hidden");
  } else {
    $("duplicateWarn").classList.add("hidden");
  }

  const d = scan.omrData?.diagnostics || {};
  const bookletNo = scan.omrData?.detected_booklet_number ? ` • Booklet#: ${scan.omrData.detected_booklet_number}` : "";
  const comm = scan.omrData?.detected_community ? ` • Community: ${scan.omrData.detected_community}` : "";
  $("scanDiagnostics").textContent = `Align: ${scan.omrData?.alignment_method || "ocr"} • ${d.processing_ms ?? 0}ms • Flagged: ${d.uncertainty_count ?? 0}${bookletNo}${comm}`;
  $("scanDiagnostics").classList.remove("hidden");

  updateHud();
  renderResultsSidebar();
}

function updateHud() {
  const scan = state.activeScan;
  if (!scan) return;
  const s = scan.summary;
  $("hudScore").textContent = `${s.earned} / ${s.total}`;
  $("hudPct").textContent = `${s.percentage}% (${s.passed ? "PASS" : "FAIL"})`;
  $("hudPct").style.color = s.passed ? "var(--green)" : "var(--red)";
  $("hudGrade").textContent = s.grade;
  const unc = scan.results.filter((r) => r.requiresReview).length;
  $("hudMeta").textContent = `C:${s.correctCount ?? 0} W:${s.incorrectCount ?? 0} B:${s.blankCount ?? 0} U:${unc}`;
  $("scoreHud").classList.remove("hidden");
}

function renderResultsSidebar() {
  const scan = state.activeScan;
  const list = $("resultsList");
  list.innerHTML = "";
  if (!scan) return;

  const friendlyStatus = {
    correct: "Right",
    wrong: "Wrong",
    partial: "Half Marks",
    uncertain: "Needs Check",
    blank: "Blank",
    multiple: "Multiple Marks",
  };

  scan.results.forEach((r, idx) => {
    const card = document.createElement("div");
    card.className = `result-card ${r.status}`;

    const top = document.createElement("div");
    top.className = "result-top";
    const leftSpan = document.createElement("span");
    leftSpan.textContent = `Q${r.q} [${r.section || "General"}]: ${friendlyStatus[r.status] || r.status}${r.examinerApproved ? " (Confirmed)" : ""}`;
    const rightSpan = document.createElement("span");
    rightSpan.textContent = `${r.earned} / ${r.points}`;
    top.append(leftSpan, rightSpan);

    const meta = document.createElement("div");
    meta.className = "result-meta";
    const detText = document.createElement("span");
    detText.textContent = `Det: ${r.detected ?? "Blank"} | Exp: ${r.expected} | Conf: ${r.confidence ?? 100}%`;

    const actions = document.createElement("span");
    actions.className = "btn-group";
    [
      ["correct", "✓", "Mark Right"],
      ["partial", "½", "Half Marks"],
      ["wrong", "✗", "Mark Wrong"],
    ].forEach(([st, sym, tip]) => {
      const b = document.createElement("button");
      b.className = "btn btn-small";
      b.textContent = sym;
      b.title = tip;
      b.addEventListener("click", () => applyManualOverride(st, idx));
      actions.appendChild(b);
    });

    meta.append(detText, actions);
    card.append(top, meta);
    list.appendChild(card);
  });
}

// Module 4 Annotated OMR Overlay (Green=Correct, Red=Incorrect, Blue=Blank, Orange=Uncertain/Multiple)
function drawOmrOverlay() {
  const canvas = $("overlayCanvas");
  const ctx = canvas.getContext("2d");
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  const scan = state.activeScan;
  if (!$("chkShowOverlay").checked || !scan || !scan.results.length) return;
  if ($("layerModeSelect").value === "original" && scan.omrData?.alignment_method !== "tesseract_ocr") return;

  ctx.save();
  ctx.globalAlpha = parseFloat($("overlayOpacity").value);
  const showExp = $("chkShowExpected").checked;

  const colorMap = {
    correct: "#22c55e",
    wrong: "#ef4444",
    blank: "#3b82f6",
    partial: "#f97316",
    uncertain: "#f97316",
    multiple: "#f97316",
  };

  for (const r of scan.results) {
    const color = colorMap[r.status] || "#3b82f6";

    if (Array.isArray(r.bubbles) && r.bubbles.length) {
      for (const b of r.bubbles) {
        const isDetected = r.detected && String(r.detected).split(",").includes(b.option);
        const isExpected = r.expected && String(r.expected).toUpperCase() === b.option;

        if (isDetected) {
          ctx.beginPath();
          ctx.arc(b.cx, b.cy, b.r + 3, 0, Math.PI * 2);
          ctx.strokeStyle = color;
          ctx.lineWidth = 3;
          ctx.stroke();
          ctx.fillStyle = color + "33";
          ctx.fill();
        } else if (showExp && isExpected && r.status !== "correct") {
          ctx.beginPath();
          ctx.arc(b.cx, b.cy, b.r + 2, 0, Math.PI * 2);
          ctx.setLineDash([4, 3]);
          ctx.strokeStyle = "#22c55e";
          ctx.lineWidth = 2.5;
          ctx.stroke();
          ctx.setLineDash([]);
        }
      }

      if (r.status === "blank") {
        const b0 = r.bubbles[0];
        ctx.beginPath();
        ctx.arc(b0.cx, b0.cy, b0.r + 2, 0, Math.PI * 2);
        ctx.strokeStyle = "#3b82f6";
        ctx.lineWidth = 1.5;
        ctx.stroke();
      }
    } else if (r.bbox) {
      const { x0, y0, x1, y1 } = r.bbox;
      ctx.strokeStyle = color;
      ctx.lineWidth = 3;
      ctx.strokeRect(x0 - 6, y0 - 6, x1 - x0 + 12, y1 - y0 + 12);
    }
  }
  ctx.restore();
}

function onOverlayClick(e) {
  const scan = state.activeScan;
  if (!scan || !scan.results.length) return;

  const canvas = $("overlayCanvas");
  const rect = canvas.getBoundingClientRect();
  const scaleX = canvas.width / rect.width;
  const scaleY = canvas.height / rect.height;
  const cx = (e.clientX - rect.left) * scaleX;
  const cy = (e.clientY - rect.top) * scaleY;

  let hitIdx = -1;
  scan.results.forEach((r, idx) => {
    if (Array.isArray(r.bubbles) && r.bubbles.length) {
      const b0 = r.bubbles[0];
      const bN = r.bubbles[r.bubbles.length - 1];
      if (cx >= b0.cx - b0.r - 12 && cx <= bN.cx + bN.r + 24 && Math.abs(cy - b0.cy) <= b0.r + 10) {
        hitIdx = idx;
      }
    } else if (r.bbox) {
      if (cx >= r.bbox.x0 - 10 && cx <= r.bbox.x1 + 120 && cy >= r.bbox.y0 - 10 && cy <= r.bbox.y1 + 10) hitIdx = idx;
    }
  });

  if (hitIdx < 0) {
    $("overridePopover").classList.add("hidden");
    return;
  }

  state.overrideTargetIdx = hitIdx;
  const r = scan.results[hitIdx];
  $("popoverTitle").textContent = `Q${r.q} Override (Expected: ${r.expected})`;
  $("popoverDetails").textContent = `Fill: ${r.fill_percentage ?? 0}% | Conf: ${r.confidence ?? 0}% | Status: ${r.omrStatus || r.status}`;
  $("popoverOptionInput").value = r.detected || "";
  $("popoverReasonInput").value = "";

  const wrapperRect = $("sheetWrapper").getBoundingClientRect();
  const relX = (e.clientX - wrapperRect.left) / state.zoom;
  const relY = (e.clientY - wrapperRect.top) / state.zoom;
  const pop = $("overridePopover");
  pop.style.left = `${Math.max(8, Math.min(relX, wrapperRect.width / state.zoom - 250))}px`;
  pop.style.top = `${Math.max(8, relY + 10)}px`;
  pop.classList.remove("hidden");
}

async function applyManualOverride(newStatus, idxDirect = null) {
  const scan = state.activeScan;
  const idx = idxDirect !== null ? idxDirect : state.overrideTargetIdx;
  if (!scan || idx === null || !scan.results[idx]) return;

  const r = scan.results[idx];
  const newDet = idxDirect === null ? $("popoverOptionInput").value.trim() : r.detected;
  const reason = idxDirect === null ? $("popoverReasonInput").value.trim() : "Examiner manual override";

  r.detected = newDet || null;
  r.status = newStatus;
  r.examinerApproved = true;
  r.requiresReview = false;
  r.earned = newStatus === "correct" ? r.points : newStatus === "partial" ? Number((r.points * 0.5).toFixed(2)) : 0;

  const exam = state.exams.find((e) => e.id === $("scanExamSelect").value);
  scan.summary = computeClientSummary(scan.results, exam?.passThreshold);

  $("overridePopover").classList.add("hidden");
  drawOmrOverlay();
  updateHud();
  renderResultsSidebar();

  if (scan.savedSubmissionId) {
    try {
      await apiFetch(`/api/submissions/${scan.savedSubmissionId}/override`, {
        method: "POST",
        body: { q: r.q, newDetected: r.detected, newStatus, newEarned: r.earned, reason },
      });
      showToast(`Q${r.q} override saved`);
      refreshDashboardAndGradebook();
      refreshReviewQueue();
    } catch (err) {
      showToast(err.message, true);
    }
  }
}

function computeClientSummary(results, passThreshold = 60) {
  const total = Number(results.reduce((s, r) => s + (Number(r.points) || 1), 0).toFixed(2));
  const earned = Number(results.reduce((s, r) => s + (Number(r.earned) || 0), 0).toFixed(2));
  const percentage = total > 0 ? Math.round((earned / total) * 100) : 0;
  const passed = percentage >= (Number(passThreshold) || 60);
  const grade = percentage >= 90 ? "A" : percentage >= 80 ? "B" : percentage >= 70 ? "C" : percentage >= 60 ? "D" : "F";
  return {
    earned,
    total,
    percentage,
    grade,
    passed,
    correctCount: results.filter((r) => r.status === "correct").length,
    incorrectCount: results.filter((r) => r.status === "wrong").length,
    blankCount: results.filter((r) => r.status === "blank").length,
  };
}

function buildAnnotatedDataUrl() {
  const scan = state.activeScan;
  const img = $("sheetImage");
  if (!scan || !img.naturalWidth) return null;
  const out = document.createElement("canvas");
  out.width = img.naturalWidth;
  out.height = img.naturalHeight;
  const ctx = out.getContext("2d");
  ctx.drawImage(img, 0, 0);
  ctx.drawImage($("overlayCanvas"), 0, 0);
  const s = scan.summary;
  ctx.fillStyle = "rgba(11, 14, 20, 0.92)";
  ctx.fillRect(out.width - 250, 18, 232, 84);
  ctx.fillStyle = "#fff";
  ctx.font = "bold 22px Arial";
  ctx.fillText(`${s.earned} / ${s.total} (${s.grade})`, out.width - 234, 52);
  ctx.fillStyle = s.passed ? "#22c55e" : "#ef4444";
  ctx.font = "bold 15px Arial";
  ctx.fillText(`${s.percentage}% • ${s.passed ? "PASS" : "FAIL"}`, out.width - 234, 82);
  return out.toDataURL("image/png");
}

async function saveActiveSubmission() {
  const scan = state.activeScan;
  if (!scan || !scan.results.length) return;
  try {
    const payload = {
      examId: $("scanExamSelect").value,
      studentName: $("studentNameInput").value.trim() || scan.name.replace(/\.[^.]+$/, ""),
      studentId: $("studentRollInput").value.trim() || "-",
      setCode: $("studentSetInput").value.trim() || null,
      earned: scan.summary.earned,
      total: scan.summary.total,
      percentage: scan.summary.percentage,
      grade: scan.summary.grade,
      passed: scan.summary.passed,
      uncertaintyCount: scan.results.filter((r) => r.requiresReview).length,
      alignmentMethod: scan.omrData?.alignment_method || "ocr",
      imageHash: scan.imageHash,
      annotatedImageDataUrl: buildAnnotatedDataUrl(),
      results: scan.results,
    };
    const saved = await apiFetch("/api/submissions", { method: "POST", body: payload });
    scan.savedSubmissionId = saved.id;
    showToast(`Saved (${saved.reviewStatus === "pending_review" ? "Queued for Manual Review" : "Approved"})`);
    refreshDashboardAndGradebook();
    refreshReviewQueue();
  } catch (err) {
    showToast(err.message, true);
  }
}

function exportAnnotatedPng() {
  const url = buildAnnotatedDataUrl();
  if (!url) return;
  const a = document.createElement("a");
  a.href = url;
  a.download = `annotated-${$("studentNameInput").value.trim() || "omr-sheet"}.png`;
  a.click();
}

function exportActiveJson() {
  const scan = state.activeScan;
  if (!scan) return;
  const blob = new Blob([JSON.stringify({ summary: scan.summary, results: scan.results }, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `omr-report-${Date.now()}.json`;
  a.click();
  URL.revokeObjectURL(url);
}

// ==================== SERVER-SIDE BULK BATCH PROCESSING ====================
async function uploadBulkBatch(files) {
  try {
    const fd = new FormData();
    files.forEach((f) => fd.append("files", f));
    fd.append("examId", $("scanExamSelect").value);
    fd.append("templateId", $("scanTemplateSelect").value);

    const res = await apiFetch("/api/batches", { method: "POST", body: fd });
    state.activeBatchId = res.batchId;
    switchView("batch");
    showToast(`Batch ${res.batchId} started (${res.totalSheets} sheet/pages)`);
    pollBatch(res.batchId);
  } catch (err) {
    showToast(err.message, true);
  }
}

async function pollBatch(batchId) {
  clearTimeout(state.batchPollTimer);
  try {
    const data = await apiFetch(`/api/batches/${batchId}`);
    renderActiveBatchCard(data.batch, data.sheets);
    if (data.batch.status === "processing" || data.batch.status === "queued") {
      state.batchPollTimer = setTimeout(() => pollBatch(batchId), 1000);
    } else {
      refreshBatches();
      refreshDashboardAndGradebook();
      refreshReviewQueue();
    }
  } catch (err) {
    console.warn("Batch poll error:", err.message);
  }
}

function renderActiveBatchCard(batch, sheets) {
  $("activeBatchCard").classList.remove("hidden");
  $("activeBatchTitle").textContent = `Batch ${batch.id} — ${batch.status.toUpperCase()}`;
  const done = (batch.processed_sheets || 0) + (batch.failed_sheets || 0);
  const pct = batch.total_sheets ? Math.round((done / batch.total_sheets) * 100) : 0;
  $("batchProgressBar").style.width = `${pct}%`;
  $("batchSummaryText").textContent = `${batch.processed_sheets} completed/duplicate • ${batch.failed_sheets} failed • ${batch.total_sheets} total`;
  $("btnRetryBatch").classList.toggle("hidden", (batch.failed_sheets || 0) === 0);

  const tbody = $("batchSheetsBody");
  tbody.innerHTML = "";
  sheets.forEach((s) => {
    const tr = document.createElement("tr");
    tr.innerHTML = `<td>${escapeHtml(s.original_filename)}</td><td>${escapeHtml(s.status)}</td><td>${escapeHtml(s.error_message || "-")}</td><td></td>`;
    const td = tr.lastElementChild;
    if (s.submission_id) {
      const btn = document.createElement("button");
      btn.className = "btn btn-small";
      btn.textContent = "View Result";
      btn.addEventListener("click", () => openSubmissionDetailModal(s.submission_id));
      td.appendChild(btn);
    }
    tbody.appendChild(tr);
  });
}

async function refreshBatches() {
  if (!state.user) return;
  try {
    const list = await apiFetch("/api/batches");
    const tbody = $("batchHistoryBody");
    tbody.innerHTML = "";
    list.forEach((b) => {
      const tr = document.createElement("tr");
      tr.innerHTML = `<td>${escapeHtml(b.id)}</td><td>${escapeHtml(b.exam_name || b.exam_id)}</td><td>${escapeHtml(b.status)}</td><td>${b.processed_sheets}/${b.total_sheets}</td><td>${b.failed_sheets}</td><td>${escapeHtml(new Date(b.created_at).toLocaleString())}</td><td></td>`;
      const btn = document.createElement("button");
      btn.className = "btn btn-small";
      btn.textContent = "Monitor";
      btn.addEventListener("click", () => pollBatch(b.id));
      tr.lastElementChild.appendChild(btn);
      tbody.appendChild(tr);
    });
  } catch (err) {
    console.warn("Refresh batches skipped:", err.message);
  }
}

// ==================== MANUAL REVIEW QUEUE ====================
async function refreshReviewQueue() {
  if (!state.user) return;
  try {
    const queue = await apiFetch("/api/review-queue");
    state.reviewQueue = queue;
    const badge = $("reviewBadge");
    badge.textContent = String(queue.length);
    badge.classList.toggle("hidden", queue.length === 0);

    const tbody = $("reviewQueueBody");
    tbody.innerHTML = "";
    if (!queue.length) {
      tbody.innerHTML = '<tr><td colspan="7" class="muted">No sheets pending manual review.</td></tr>';
      return;
    }
    queue.forEach((item) => {
      const tr = document.createElement("tr");
      tr.innerHTML = `<td>${escapeHtml(item.studentName)}</td><td>${escapeHtml(item.studentId)}</td><td>${escapeHtml(item.examName)}</td><td>${item.earned}/${item.total} (${item.percentage}%)</td><td>${item.uncertaintyCount}</td><td>${escapeHtml(item.reviewStatus)}</td><td></td>`;
      const td = tr.lastElementChild;
      const btnOpen = document.createElement("button");
      btnOpen.className = "btn btn-small";
      btnOpen.textContent = "Inspect";
      btnOpen.addEventListener("click", () => openSubmissionDetailModal(item.id));

      const btnApp = document.createElement("button");
      btnApp.className = "btn btn-small btn-primary";
      btnApp.textContent = "Approve";
      btnApp.addEventListener("click", async () => {
        await apiFetch(`/api/submissions/${item.id}/approve-review`, { method: "POST" });
        showToast("Submission approved & finalized");
        refreshReviewQueue();
        refreshDashboardAndGradebook();
      });
      td.append(btnOpen, document.createTextNode(" "), btnApp);
      tbody.appendChild(tr);
    });
  } catch (err) {
    console.warn("Review queue failed:", err.message);
  }
}

// ==================== SAMPLE OMR, CAMERA, CALIBRATION ====================
async function generateAndAnalyzeSample(tiltedShadow) {
  const exam = state.exams.find((e) => e.id === $("scanExamSelect").value) || state.exams[0];
  const tplId = $("scanTemplateSelect").value || exam?.omrTemplateId || "std-omr-20";
  const tpl = state.templates.find((t) => t.id === tplId) || state.templates[0];
  const opts = tpl?.options || ["A", "B", "C", "D"];
  const filled = {};
  (exam?.questions || []).forEach((q, idx) => {
    if (q.type === "mcq") {
      if (idx === 2) filled[q.q] = q.answer === opts[0] ? opts[2] : opts[0];
      else if (idx === 4) filled[q.q] = [opts[0], opts[3] || opts[1]];
      else filled[q.q] = q.answer;
    }
  });

  try {
    setScanStatus("Generating demo OMR sheet...", "working");
    const gen = await apiFetch("/api/omr/template-sheet", {
      method: "POST",
      body: {
        config: { template_id: tplId, exam_name: exam?.name || "Sample Exam", question_count: tpl?.question_count || 20, options: opts },
        filled_answers: filled,
        student_info: { student_name: "Alex Rivera", student_id: "2026-0419" },
        set_code: "B",
      },
    });

    const img = new Image();
    img.onload = async () => {
      const c = document.createElement("canvas");
      c.width = tiltedShadow ? img.width + 180 : img.width;
      c.height = tiltedShadow ? img.height + 160 : img.height;
      const ctx = c.getContext("2d");
      if (tiltedShadow) {
        ctx.fillStyle = "#3a3530";
        ctx.fillRect(0, 0, c.width, c.height);
        ctx.save();
        ctx.translate(c.width / 2, c.height / 2);
        ctx.rotate((4.5 * Math.PI) / 180);
        ctx.drawImage(img, -img.width / 2, -img.height / 2);
        const grad = ctx.createLinearGradient(-img.width / 2, -img.height / 2, img.width / 2, img.height / 2);
        grad.addColorStop(0, "rgba(0,0,0,0)");
        grad.addColorStop(1, "rgba(0,0,0,0.45)");
        ctx.fillStyle = grad;
        ctx.fillRect(-img.width / 2, -img.height / 2, img.width, img.height);
        ctx.restore();
      } else {
        ctx.drawImage(img, 0, 0);
      }

      $("studentNameInput").value = "Alex Rivera";
      $("studentRollInput").value = "2026-0419";
      c.toBlob((blob) => {
        const f = new File([blob], tiltedShadow ? "sample-tilted-shadow.jpg" : "sample-omr.jpg", { type: "image/jpeg" });
        handleSingleUpload(f);
      }, "image/jpeg", 0.92);
    };
    img.src = gen.image;
  } catch (err) {
    showToast(err.message, true);
  }
}

async function openPrintableOmrModal() {
  const exam = state.exams.find((e) => e.id === $("scanExamSelect").value) || state.exams[0];
  const tpl = state.templates.find((t) => t.id === $("scanTemplateSelect").value) || state.templates[0];
  try {
    const gen = await apiFetch("/api/omr/template-sheet", {
      method: "POST",
      body: {
        config: {
          template_id: tpl?.id || "std-omr-20",
          exam_name: exam?.name || "Examination",
          question_count: tpl?.question_count || 20,
          options: tpl?.options || ["A", "B", "C", "D"],
        },
      },
    });
    $("printableOmrImg").src = gen.image;
    $("printOmrModal").classList.remove("hidden");
  } catch (err) {
    showToast(err.message, true);
  }
}

async function openCamera() {
  try {
    state.cameraStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } });
    $("cameraVideo").srcObject = state.cameraStream;
    $("emptyStage").classList.add("hidden");
    $("sheetWrapper").classList.add("hidden");
    $("cameraBox").classList.remove("hidden");
  } catch (err) {
    showToast("Camera unavailable: " + err.message, true);
  }
}

function closeCamera() {
  if (state.cameraStream) {
    state.cameraStream.getTracks().forEach((t) => t.stop());
    state.cameraStream = null;
  }
  $("cameraBox").classList.add("hidden");
}

function captureCameraPhoto() {
  const v = $("cameraVideo");
  const c = document.createElement("canvas");
  c.width = v.videoWidth;
  c.height = v.videoHeight;
  c.getContext("2d").drawImage(v, 0, 0);
  c.toBlob((blob) => {
    handleSingleUpload(new File([blob], `camera-${Date.now()}.jpg`, { type: "image/jpeg" }));
  }, "image/jpeg", 0.92);
}

async function runPersistentTesseract(file) {
  const t0 = performance.now();
  if (!state.tesseractWorker) state.tesseractWorker = await Tesseract.createWorker("eng");
  const res = await state.tesseractWorker.recognize(file);
  const text = res.data.text || "";
  const nameMatch = text.match(/Student\s*[:\-]\s*([A-Za-z\s\.]+?)(?:\s{2,}|\n|ID|$)/i);
  const idMatch = text.match(/ID\s*[:\-]\s*([A-Za-z0-9\-]+)/i);
  return {
    lines: res.data.lines || [],
    text,
    studentName: nameMatch ? nameMatch[1].trim() : "",
    studentRoll: idMatch ? idMatch[1].trim() : "",
    ms: Math.round(performance.now() - t0),
  };
}

function gradeOcrLines(lines, exam) {
  return (exam?.questions || []).map((qItem) => {
    const regex = new RegExp(`^\\s*(?:Q\\s*)?${qItem.q}\\s*[\\.:\\)\\-]\\s*(.+)$`, "i");
    const line = lines.find((l) => regex.test(l.text));
    if (!line) {
      return { q: qItem.q, section: qItem.section || "General", type: qItem.type, expected: qItem.answer, detected: null, classification: "BLANK", confidence: 100, earned: 0, points: qItem.points, status: "blank" };
    }
    const raw = line.text.match(regex)[1].trim();
    const detected = qItem.type === "mcq" ? (raw.match(/\b([A-E1-5])\b/i)?.[1] || raw.charAt(0)).toUpperCase() : raw;
    const ok = detected.toLowerCase() === qItem.answer.toLowerCase();
    return {
      q: qItem.q,
      section: qItem.section || "General",
      type: qItem.type,
      expected: qItem.answer,
      detected,
      bbox: line.bbox,
      classification: "ANSWERED",
      confidence: 85,
      earned: ok ? qItem.points : 0,
      points: qItem.points,
      status: ok ? "correct" : "wrong",
    };
  });
}

function populateCalibrationEditor(tplId) {
  const tpl = state.templates.find((t) => t.id === tplId);
  if (!tpl) return;
  const cal = tpl.calibration || {};
  $("calTplName").value = tpl.name;
  $("calQCount").value = tpl.question_count;
  $("calOptions").value = (tpl.options || ["A", "B", "C", "D"]).join(",");
  $("calFillThresh").value = cal.fill_threshold ?? 0.45;
  $("calBlankThresh").value = cal.blank_threshold ?? 0.22;
  $("calAmbDelta").value = cal.ambiguous_delta ?? 0.14;
  $("calConfThresh").value = cal.confidence_threshold ?? 0.58;
  $("calRadiusScale").value = cal.bubble_radius_scale ?? 1.0;
  $("calOffsetXY").value = `${cal.grid_offset_x ?? 0},${cal.grid_offset_y ?? 0}`;
  previewCalibrationSheet();
}

function readCalForm(asNew = false) {
  const [ox, oy] = ($("calOffsetXY").value || "0,0").split(",").map((n) => parseFloat(n) || 0);
  return {
    id: asNew ? undefined : $("calTemplateSelect").value,
    name: asNew ? `${$("calTplName").value.trim()} Copy` : $("calTplName").value.trim(),
    question_count: parseInt($("calQCount").value, 10) || 20,
    options: $("calOptions").value.split(",").map((s) => s.trim().toUpperCase()).filter(Boolean),
    calibration: {
      fill_threshold: parseFloat($("calFillThresh").value) || 0.45,
      blank_threshold: parseFloat($("calBlankThresh").value) || 0.22,
      ambiguous_delta: parseFloat($("calAmbDelta").value) || 0.14,
      confidence_threshold: parseFloat($("calConfThresh").value) || 0.58,
      bubble_radius_scale: parseFloat($("calRadiusScale").value) || 1.0,
      grid_offset_x: ox,
      grid_offset_y: oy,
    },
  };
}

async function createNewOmrTemplate() {
  try {
    const saved = await apiFetch("/api/templates", { method: "POST", body: readCalForm(true) });
    await loadExamsAndTemplates();
    $("calTemplateSelect").value = saved.id;
    populateCalibrationEditor(saved.id);
    showToast("Created new OMR layout");
  } catch (err) {
    showToast(err.message, true);
  }
}

async function saveOmrTemplateCalibration() {
  try {
    const saved = await apiFetch("/api/templates", { method: "POST", body: readCalForm(false) });
    await loadExamsAndTemplates();
    $("calTemplateSelect").value = saved.id;
    previewCalibrationSheet();
    showToast("Calibration saved");
  } catch (err) {
    showToast(err.message, true);
  }
}

async function previewCalibrationSheet() {
  const form = readCalForm(false);
  try {
    const out = await apiFetch("/api/omr/template-sheet", {
      method: "POST",
      body: {
        config: {
          template_id: form.id || "preview",
          exam_name: form.name || "OMR Preview",
          question_count: form.question_count,
          options: form.options,
          ...form.calibration,
        },
      },
    });
    $("calPreviewImg").src = out.image;
  } catch {}
}

// ==================== DASHBOARD, RANKINGS, ANALYTICS & EXPORTS ====================
async function refreshDashboardAndGradebook() {
  if (!state.user) return;
  try {
    const examFilter = $("analyticsExamFilter")?.value || "";
    const qs = examFilter ? `?examId=${encodeURIComponent(examFilter)}` : "";
    const [subs, ana, org] = await Promise.all([
      apiFetch("/api/submissions"),
      apiFetch(`/api/analytics${qs}`),
      apiFetch("/api/auth/organization").catch(() => null),
    ]);
    state.submissions = subs;
    state.analytics = ana;
    state.orgInfo = org;
    renderDashboard();
    renderGradebookTable();
    renderAnalyticsView();
  } catch (err) {
    console.warn("Refresh failed:", err.message);
  }
}

function renderDashboard() {
  const a = state.analytics || {};
  $("dashKpis").innerHTML = `
    <div class="stat-box"><div class="stat-val">${a.count ?? 0}</div><div class="stat-lbl">Sheets Graded</div></div>
    <div class="stat-box"><div class="stat-val">${a.totalExams ?? 0}</div><div class="stat-lbl">Examinations</div></div>
    <div class="stat-box"><div class="stat-val">${a.avgPct ?? 0}%</div><div class="stat-lbl">Average Score</div></div>
    <div class="stat-box"><div class="stat-val">${a.passRate ?? 0}%</div><div class="stat-lbl">Pass Rate</div></div>
    <div class="stat-box"><div class="stat-val">${a.pendingReviewCount ?? 0}</div><div class="stat-lbl">Pending Reviews</div></div>
  `;

  const recent = $("dashRecentList");
  recent.innerHTML = "";
  (state.submissions || []).slice(0, 6).forEach((s) => {
    const card = document.createElement("div");
    card.className = `result-card ${s.passed ? "correct" : "wrong"}`;
    card.textContent = `#${s.rank} ${s.studentName} (${s.studentId}) — ${s.examName}: ${s.earned}/${s.total} (${s.percentage}% • ${s.grade})`;
    recent.appendChild(card);
  });

  const usageBox = $("dashUsageBox");
  usageBox.innerHTML = "";
  if (state.orgInfo) {
    const o = state.orgInfo;
    [
      `Organization: ${o.organization.name}`,
      `Subscription Plan: ${o.organization.planName} ($${o.organization.priceMonthly}/mo)`,
      `Monthly Sheets Used: ${o.usage.sheetsThisMonth} / ${o.limits.maxSheetsPerMonth}`,
      `Examinations: ${o.usage.examsCount} / ${o.limits.maxExams}`,
      `Team Members: ${o.usage.usersCount} / ${o.limits.maxUsers}`,
    ].forEach((txt) => {
      const div = document.createElement("div");
      div.className = "result-card";
      div.textContent = txt;
      usageBox.appendChild(div);
    });
  }
}

function renderGradebookTable() {
  const q = ($("gradebookSearch").value || "").toLowerCase();
  const tbody = $("gradebookTableBody");
  tbody.innerHTML = "";

  const rows = state.submissions.filter(
    (s) => s.studentName.toLowerCase().includes(q) || s.studentId.toLowerCase().includes(q) || s.examName.toLowerCase().includes(q)
  );

  rows.forEach((s) => {
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td>#${s.rank || "-"}</td>
      <td>${escapeHtml(s.studentName)}</td>
      <td>${escapeHtml(s.studentId)}</td>
      <td>${escapeHtml(s.examName)}</td>
      <td>${s.earned} / ${s.total}</td>
      <td>${s.percentage}%</td>
      <td>${escapeHtml(s.grade)}</td>
      <td>${s.passed ? "PASS" : "FAIL"}</td>
      <td>${escapeHtml(s.reviewStatus)}</td>
      <td></td>
    `;
    const td = tr.lastElementChild;
    const btnView = document.createElement("button");
    btnView.className = "btn btn-small";
    btnView.textContent = "Inspect";
    btnView.addEventListener("click", () => openSubmissionDetailModal(s.id));

    const btnDel = document.createElement("button");
    btnDel.className = "btn btn-small";
    btnDel.textContent = "Del";
    btnDel.addEventListener("click", async () => {
      await apiFetch(`/api/submissions/${s.id}`, { method: "DELETE" });
      refreshDashboardAndGradebook();
      refreshReviewQueue();
      showToast("Submission removed");
    });

    td.append(btnView, document.createTextNode(" "), btnDel);
    tbody.appendChild(tr);
  });
}

async function openSubmissionDetailModal(subId) {
  try {
    const detail = await apiFetch(`/api/submissions/${subId}`);
    $("detailModalTitle").textContent = `${detail.student_name} (${detail.student_roll}) — ${detail.exam_name}`;
    const body = $("detailModalBody");
    body.innerHTML = "";

    const sum = document.createElement("p");
    sum.style.marginBottom = "10px";
    sum.textContent = `Score: ${detail.earned}/${detail.total} (${detail.percentage}% • Grade ${detail.grade} • ${detail.passed ? "PASS" : "FAIL"}) | Status: ${detail.review_status}`;
    body.appendChild(sum);

    if (detail.hasAnnotatedImage) {
      const linkBar = document.createElement("div");
      linkBar.className = "btn-group";
      linkBar.style.marginBottom = "12px";
      const img = document.createElement("img");
      img.src = `/api/submissions/${subId}/annotated`;
      img.alt = "Annotated OMR Sheet";
      img.style.cssText = "max-width:100%;max-height:420px;border-radius:6px;border:1px solid var(--border);display:block;margin-bottom:12px;";
      const aAnn = document.createElement("a");
      aAnn.href = `/api/submissions/${subId}/annotated`;
      aAnn.download = `annotated-${detail.student_name}.png`;
      aAnn.className = "btn btn-small btn-primary";
      aAnn.textContent = "Download Annotated Sheet";
      linkBar.appendChild(aAnn);
      if (detail.hasOriginalImage) {
        const aOrig = document.createElement("a");
        aOrig.href = `/api/submissions/${subId}/original`;
        aOrig.target = "_blank";
        aOrig.className = "btn btn-small";
        aOrig.textContent = "View Original Upload";
        linkBar.appendChild(aOrig);
      }
      body.append(linkBar, img);
    }

    const tbl = document.createElement("table");
    tbl.className = "data-table";
    tbl.innerHTML = `<thead><tr><th>Q#</th><th>Section</th><th>Detected</th><th>Expected</th><th>Status</th><th>Conf</th><th>Marks</th></tr></thead><tbody></tbody>`;
    const tb = tbl.querySelector("tbody");
    detail.results.forEach((r) => {
      const tr = document.createElement("tr");
      tr.innerHTML = `<td>Q${r.q}</td><td>${escapeHtml(r.section)}</td><td>${escapeHtml(r.detected ?? "BLANK")}</td><td>${escapeHtml(r.expected)}</td><td>${escapeHtml(r.classification)}</td><td>${r.confidence}%</td><td>${r.earned}/${r.points}</td>`;
      tb.appendChild(tr);
    });
    body.appendChild(tbl);

    if (detail.overrides?.length) {
      const h = document.createElement("h4");
      h.style.marginTop = "14px";
      h.textContent = "Manual Override Audit History";
      body.appendChild(h);
      detail.overrides.forEach((ov) => {
        const p = document.createElement("p");
        p.className = "muted";
        p.textContent = `Q${ov.q_num}: ${ov.old_status} (${ov.old_earned}) -> ${ov.new_status} (${ov.new_earned}) — ${ov.reason}`;
        body.appendChild(p);
      });
    }
    $("detailModal").classList.remove("hidden");
  } catch (err) {
    showToast(err.message, true);
  }
}

function renderAnalyticsView() {
  const a = state.analytics || {};
  $("analyticsKpis").innerHTML = `
    <div class="stat-box"><div class="stat-val">${a.count ?? 0}</div><div class="stat-lbl">Evaluated</div></div>
    <div class="stat-box"><div class="stat-val">${a.avgPct ?? 0}%</div><div class="stat-lbl">Mean</div></div>
    <div class="stat-box"><div class="stat-val">${a.medianPct ?? 0}%</div><div class="stat-lbl">Median</div></div>
    <div class="stat-box"><div class="stat-val">${a.highPct ?? 0}%</div><div class="stat-lbl">Highest</div></div>
    <div class="stat-box"><div class="stat-val">${a.lowPct ?? 0}%</div><div class="stat-lbl">Lowest</div></div>
    <div class="stat-box"><div class="stat-val">${a.passRate ?? 0}%</div><div class="stat-lbl">Pass Rate</div></div>
    <div class="stat-box"><div class="stat-val">${a.uncertaintyTotal ?? 0}</div><div class="stat-lbl">OMR Flagged</div></div>
  `;

  const chart = $("itemAnalysisChart");
  const secChart = $("sectionPerfChart");
  const uncChart = $("uncertaintyChart");
  chart.innerHTML = "";
  secChart.innerHTML = "";
  uncChart.innerHTML = "";

  (a.sectionPerformance || []).forEach((sp) => {
    const row = document.createElement("div");
    row.className = "bar-row";
    row.innerHTML = `<span>${escapeHtml(sp.section)}</span><div class="bar-track"><div class="bar-fill" style="width:${sp.avgPct}%;background:var(--primary)"></div></div><span>${sp.avgPct}%</span>`;
    secChart.appendChild(row);
  });

  (a.itemAnalysis || []).slice(0, 50).forEach((q) => {
    const color = q.accuracyPct >= 75 ? "var(--green)" : q.accuracyPct >= 50 ? "var(--amber)" : "var(--red)";
    const row = document.createElement("div");
    row.className = "bar-row";
    row.innerHTML = `<span>Q${q.q}</span><div class="bar-track"><div class="bar-fill" style="width:${q.accuracyPct}%;background:${color}"></div></div><span>${q.accuracyPct}%</span>`;
    chart.appendChild(row);

    const uRow = document.createElement("div");
    uRow.className = "result-card";
    const wrongTop = Object.entries(q.wrongDist || {}).map(([k, v]) => `${k}:${v}`).join(", ") || "none";
    uRow.textContent = `Q${q.q} (${q.section}) — Wrong: ${q.wrong} (${wrongTop}) | Blank: ${q.blank} | Flagged: ${q.uncertain}`;
    uncChart.appendChild(uRow);
  });
}

async function generateGroqAnalyticsSummary() {
  try {
    $("btnGroqSummary").disabled = true;
    $("btnGroqSummary").textContent = "Generating...";
    const out = await apiFetch("/api/analytics/summarize", {
      method: "POST",
      body: { examId: $("analyticsExamFilter").value || null },
    });
    $("groqSummaryText").textContent = out.summary;
    $("groqSummaryBox").classList.remove("hidden");
  } catch (err) {
    showToast(err.message, true);
  } finally {
    $("btnGroqSummary").disabled = false;
    $("btnGroqSummary").textContent = "✨ Groq AI Summary";
  }
}

function downloadExport(fmt) {
  const examId = $("analyticsExamFilter")?.value || "";
  const qs = examId ? `?examId=${encodeURIComponent(examId)}` : "";
  window.location.href = `/api/exports/${fmt}${qs}`;
}

// ==================== ORGANIZATION, TEAM, BACKUPS & AUDIT ====================
async function loadSettingsAndOrg() {
  if (!state.user) return;
  try {
    const orgData = await apiFetch("/api/auth/organization");
    state.orgInfo = orgData;
    $("orgNameInput").value = orgData.organization.name;
    const pSel = $("orgPlanSelect");
    pSel.innerHTML = "";
    (orgData.availablePlans || []).forEach((p) => {
      const opt = document.createElement("option");
      opt.value = p.id;
      opt.textContent = `${p.name} (${p.max_sheets_per_month} sheets/mo • $${p.price_monthly})`;
      if (p.id === orgData.organization.planId) opt.selected = true;
      pSel.appendChild(opt);
    });
  } catch {}

  try {
    const users = await apiFetch("/api/auth/users");
    const uList = $("orgUsersList");
    uList.innerHTML = "";
    users.forEach((u) => {
      const div = document.createElement("div");
      div.className = "result-card";
      div.textContent = `${u.full_name} (@${u.username}) — ${u.role}`;
      uList.appendChild(div);
    });
  } catch {
    $("orgUsersList").innerHTML = '<p class="muted">Admin permissions required to manage team.</p>';
  }

  try {
    const [logs, backups] = await Promise.all([apiFetch("/api/audit-logs"), apiFetch("/api/backups")]);
    const list = $("auditLogList");
    list.innerHTML = "";
    logs.forEach((l) => {
      const div = document.createElement("div");
      div.className = "result-card";
      div.textContent = `[${new Date(l.created_at).toLocaleString()}] ${l.username} -> ${l.action} (${l.resource})`;
      list.appendChild(div);
    });
    $("backupList").textContent = backups.length ? `Latest backups: ${backups.slice(0, 3).join(", ")}` : "No backups created yet.";
  } catch {
    $("auditLogList").innerHTML = '<p class="muted">Admin privileges required to view audit logs.</p>';
  }
}

async function saveOrganizationSettings() {
  try {
    const res = await apiFetch("/api/auth/organization", {
      method: "POST",
      body: { name: $("orgNameInput").value.trim(), planId: $("orgPlanSelect").value },
    });
    $("orgHeaderLabel").textContent = `${res.organization.name} • Multi-Tenant OMR SaaS`;
    showToast("Organization settings updated");
    refreshDashboardAndGradebook();
  } catch (err) {
    showToast(err.message, true);
  }
}

async function createTeamUser() {
  try {
    await apiFetch("/api/auth/users", {
      method: "POST",
      body: {
        fullName: $("newUsrName").value.trim(),
        username: $("newUsrUsername").value.trim(),
        password: $("newUsrPass").value,
        role: $("newUsrRole").value,
      },
    });
    $("newUsrName").value = "";
    $("newUsrUsername").value = "";
    $("newUsrPass").value = "";
    showToast("Team member added");
    loadSettingsAndOrg();
  } catch (err) {
    showToast(err.message, true);
  }
}

async function createDbBackup() {
  try {
    const res = await apiFetch("/api/backup", { method: "POST" });
    showToast(`Backup created: ${res.filename}`);
    loadSettingsAndOrg();
  } catch (err) {
    showToast(err.message, true);
  }
}

function setZoom(val) {
  state.zoom = Math.min(2.2, Math.max(0.5, Number(val.toFixed(2))));
  $("sheetWrapper").style.transform = `scale(${state.zoom})`;
  $("zoomLabel").textContent = `${Math.round(state.zoom * 100)}%`;
}

function setScanStatus(text, cls) {
  const p = $("scanStatusPill");
  p.textContent = text;
  p.className = `status-pill ${cls}`;
}

init();
