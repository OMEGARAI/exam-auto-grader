/**
 * Groq AI Integration Service (OpenAI-compatible API)
 * - Reads GROQ_API_KEY & GROQ_MODEL strictly from environment (never hardcoded, never logged, never sent to client)
 * - Optional: app continues operating fully via OpenCV + Tesseract + deterministic grading if key is absent
 * - Strictly prohibited from detecting OMR bubbles or calculating student marks
 */

const GROQ_ENDPOINT = "https://api.groq.com/openai/v1/chat/completions";
const DEFAULT_GROQ_MODEL = "openai/gpt-oss-120b";
const FALLBACK_GROQ_MODELS = ["openai/gpt-oss-120b", "openai/gpt-oss-20b", "qwen/qwen3.8-27b"];

function getGroqConfig(overrides = {}) {
  const apiKey = (overrides.apiKey !== undefined ? overrides.apiKey : process.env.GROQ_API_KEY || "").trim();
  const model = (overrides.model || process.env.GROQ_MODEL || DEFAULT_GROQ_MODEL).trim();
  const timeoutMs = Number(overrides.timeoutMs) || 25000;
  return {
    configured: Boolean(apiKey),
    apiKey,
    model,
    endpoint: overrides.endpoint || GROQ_ENDPOINT,
    timeoutMs,
  };
}

async function callGroqChat(messages, opts = {}) {
  const cfg = getGroqConfig(opts);
  if (!cfg.configured) {
    const err = new Error("GROQ_API_KEY is not configured");
    err.code = "GROQ_NOT_CONFIGURED";
    throw err;
  }

  const fetchImpl = opts.fetchImpl || fetch;
  let res;
  try {
    res = await fetchImpl(cfg.endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${cfg.apiKey}`,
      },
      body: JSON.stringify({
        model: cfg.model,
        temperature: 0,
        max_tokens: opts.maxTokens || 4096,
        ...(opts.jsonMode ? { response_format: { type: "json_object" } } : {}),
        messages,
      }),
      signal: AbortSignal.timeout(cfg.timeoutMs),
    });
  } catch (err) {
    if (err.name === "TimeoutError" || err.name === "AbortError") {
      const e = new Error("Groq API request timed out");
      e.code = "GROQ_TIMEOUT";
      e.status = 504;
      throw e;
    }
    const e = new Error(`Groq API network error: ${err.message}`);
    e.code = "GROQ_NETWORK";
    e.status = 502;
    throw e;
  }

  if (res.status === 401 || res.status === 403) {
    const e = new Error("Invalid or unauthorized Groq API key");
    e.code = "GROQ_AUTH_ERROR";
    e.status = 401;
    throw e;
  }
  if (res.status === 429) {
    const e = new Error("Groq API rate limit exceeded — please wait and retry");
    e.code = "GROQ_RATE_LIMIT";
    e.status = 429;
    throw e;
  }
  if (!res.ok) {
    const bodyText = await res.text().catch(() => "");
    const e = new Error(`Groq API error (${res.status}): ${bodyText.slice(0, 180)}`);
    e.code = "GROQ_API_ERROR";
    e.status = res.status;
    throw e;
  }

  const data = await res.json();
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== "string" || !content.trim()) {
    const e = new Error("Groq returned an empty response");
    e.code = "GROQ_MALFORMED";
    e.status = 502;
    throw e;
  }
  return { content, model: data.model || cfg.model, usage: data.usage || null };
}

function validateGroqKeyExtractionSchema(payload, options = {}) {
  if (!payload || typeof payload !== "object" || !Array.isArray(payload.questions)) {
    throw new Error("Malformed AI response: 'questions' array is required");
  }

  const allowedOpts = new Set(
    (options.allowedOptions || ["A", "B", "C", "D", "E", "1", "2", "3", "4", "5"]).map((o) => String(o).toUpperCase())
  );
  const warnings = Array.isArray(payload.warnings) ? payload.warnings.map(String) : [];
  const seen = new Map();
  const normalized = [];

  for (const item of payload.questions) {
    let qNum, rawOpt, conf, rawStatus, section, points;
    if (Array.isArray(item)) {
      qNum = Number(item[0]);
      rawOpt = item[1];
      conf = item[2] !== undefined ? Number(item[2]) : 0.95;
      rawStatus = item[3];
      section = item[4];
      points = item[5];
    } else if (item && typeof item === "object") {
      qNum = Number(item.question_number ?? item.q);
      rawOpt = item.correct_option !== undefined ? item.correct_option : item.answer;
      conf = item.confidence === undefined ? 0.85 : Number(item.confidence);
      rawStatus = item.status;
      section = item.section;
      points = item.points;
    } else {
      throw new Error("Malformed AI response: question entry must be an object");
    }
    if (!Number.isInteger(qNum) || qNum < 1 || qNum > 500) {
      throw new Error(`Malformed AI response: invalid question_number (${qNum})`);
    }
    const opt = rawOpt === null || rawOpt === undefined ? "" : String(rawOpt).trim().toUpperCase();
    if (!Number.isFinite(conf) || conf < 0 || conf > 1) {
      throw new Error(`Malformed AI response: invalid confidence for Q${qNum}`);
    }

    let status = String(rawStatus || (opt ? "verified" : "missing")).toLowerCase();
    if (!["verified", "uncertain", "missing", "duplicate", "invalid"].includes(status)) {
      status = opt ? "uncertain" : "missing";
    }

    if (opt && !allowedOpts.has(opt)) {
      status = "invalid";
      warnings.push(`Q${qNum}: option '${opt}' is outside expected options`);
    }
    if (!opt) {
      status = "missing";
      warnings.push(`Q${qNum}: missing answer — requires administrator entry`);
    } else if (conf < 0.7 && status === "verified") {
      status = "uncertain";
      warnings.push(`Q${qNum}: low extraction confidence (${Math.round(conf * 100)}%)`);
    }

    if (seen.has(qNum)) {
      const prev = seen.get(qNum);
      prev.status = prev.correct_option === opt ? "duplicate" : "uncertain";
      if (prev.correct_option !== opt) prev.correct_option = "";
      warnings.push(`Duplicate question number detected: Q${qNum}`);
      continue;
    }

    const entry = {
      question_number: qNum,
      correct_option: opt,
      confidence: Number(conf.toFixed(3)),
      status,
      section: section ? String(section) : "General",
      points: Number(points) > 0 ? Number(points) : 1,
    };
    seen.set(qNum, entry);
    normalized.push(entry);
  }

  normalized.sort((a, b) => a.question_number - b.question_number);

  // Check missing gaps against expectedTotal or max detected question number
  const maxQ = normalized.length ? normalized[normalized.length - 1].question_number : 0;
  const targetTotal = Math.max(Number(options.expectedTotal) || 0, Number(payload.total_questions) || 0, maxQ);
  if (targetTotal > 0 && targetTotal <= 500) {
    for (let q = 1; q <= targetTotal; q++) {
      if (!seen.has(q)) {
        warnings.push(`Q${q}: missing from extracted answer key`);
        normalized.push({
          question_number: q,
          correct_option: "",
          confidence: 0,
          status: "missing",
          section: "General",
          points: 1,
        });
      }
    }
    normalized.sort((a, b) => a.question_number - b.question_number);
  }

  return {
    questions: normalized,
    total_questions: normalized.length,
    warnings: Array.from(new Set(warnings)),
  };
}

async function callGroqWithFallback(messages, opts = {}) {
  const baseCfg = getGroqConfig(opts);
  const candidates = [baseCfg.model, ...FALLBACK_GROQ_MODELS.filter((m) => m !== baseCfg.model)];
  let lastErr;
  for (let i = 0; i < candidates.length; i++) {
    try {
      return await callGroqChat(messages, { ...opts, model: candidates[i] });
    } catch (err) {
      lastErr = err;
      if (err.code === "GROQ_RATE_LIMIT" && !opts.fetchImpl && i < candidates.length - 1) {
        await new Promise((r) => setTimeout(r, 800));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

async function extractAnswerKeyWithGroq(rawText, options = {}) {
  const text = String(rawText || "")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
  if (!text) {
    throw new Error("No OCR text provided for Groq answer key extraction");
  }

  // Split large 200+ question keys into 100-line chunks (2 calls for 200 Qs)
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const chunkSize = 100;
  const chunks = [];
  for (let i = 0; i < lines.length; i += chunkSize) {
    chunks.push(lines.slice(i, i + chunkSize).join("\n"));
  }

  const allQuestions = [];
  const allWarnings = [];
  let usedModel = null;

  for (let cIdx = 0; cIdx < chunks.length; cIdx++) {
    const chunk = chunks[cIdx];
    const prompt = [
      "Extract every question number and exact answer option from this OCR answer key.",
      "Rules:",
      "1. Preserve the option character EXACTLY as written (keep 1/2/3/4 as digits, keep A/B/C/D as letters; NEVER convert digits to letters).",
      "2. Never invent missing answers (use \"\" and \"missing\" if unreadable). Keep duplicates if repeated.",
      "3. Return ONLY JSON: {\"questions\":[[q_num, exact_option_str, confidence_0_to_1, \"verified\"]],\"warnings\":[]}",
      "",
      chunk,
    ].join("\n");

    const preferredModel = options.model || process.env.GROQ_MODEL || DEFAULT_GROQ_MODEL;
    const reply = await callGroqWithFallback(
      [
        { role: "system", content: "Strict exam answer key JSON parser." },
        { role: "user", content: prompt },
      ],
      { ...options, model: preferredModel, maxTokens: 4096, jsonMode: true }
    );
    usedModel = reply.model;

    let parsed;
    try {
      const cleaned = reply.content.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "");
      parsed = JSON.parse(cleaned);
    } catch {
      const e = new Error("Malformed AI response: Groq did not return valid JSON");
      e.code = "GROQ_MALFORMED";
      e.status = 502;
      throw e;
    }

    if (!parsed || !Array.isArray(parsed.questions)) {
      const e = new Error("Malformed AI response: missing 'questions' array");
      e.code = "GROQ_MALFORMED";
      e.status = 502;
      throw e;
    }
    allQuestions.push(...parsed.questions);
    if (Array.isArray(parsed.warnings)) allWarnings.push(...parsed.warnings);
  }

  const validated = validateGroqKeyExtractionSchema(
    { questions: allQuestions, total_questions: options.expectedTotal || allQuestions.length, warnings: allWarnings },
    options
  );

  return {
    ...validated,
    model: usedModel,
    aiAssisted: true,
    verifiedByAdmin: false,
  };
}

function verifyAnswerKeyLocally(questions, { expectedTotal = 0, allowedOptions = ["A", "B", "C", "D", "E", "1", "2", "3", "4", "5"] } = {}) {
  const allowed = new Set(allowedOptions.map((o) => String(o).toUpperCase()));
  const seen = new Map();
  const warnings = [];
  const checked = [];

  for (const item of questions || []) {
    const qNum = Number(item.question_number ?? item.q);
    const opt = String(item.correct_option ?? item.answer ?? "").trim().toUpperCase();
    const conf = item.confidence !== undefined ? Number(item.confidence) : 1.0;
    let status = "verified";

    if (!opt) {
      status = "missing";
      warnings.push(`Q${qNum}: missing answer`);
    } else if (!allowed.has(opt)) {
      status = "invalid";
      warnings.push(`Q${qNum}: invalid option '${opt}'`);
    } else if (conf < 0.7) {
      status = "uncertain";
      warnings.push(`Q${qNum}: low confidence (${Math.round(conf * 100)}%)`);
    }

    if (seen.has(qNum)) {
      const prev = seen.get(qNum);
      if (prev.correct_option !== opt) {
        prev.status = "uncertain";
        prev.correct_option = "";
        warnings.push(`Q${qNum}: conflicting duplicate answers (${prev.correct_option || "?"} vs ${opt})`);
      } else {
        prev.status = "duplicate";
        warnings.push(`Q${qNum}: duplicate question entry`);
      }
      continue;
    }

    const row = {
      question_number: qNum,
      correct_option: opt,
      confidence: conf,
      status,
      section: item.section || "General",
      points: Number(item.points) || 1,
    };
    seen.set(qNum, row);
    checked.push(row);
  }

  const maxQ = checked.length ? Math.max(...checked.map((c) => c.question_number)) : 0;
  const total = Math.max(Number(expectedTotal) || 0, maxQ);
  for (let q = 1; q <= total; q++) {
    if (!seen.has(q)) {
      warnings.push(`Q${q}: missing from answer key`);
      checked.push({ question_number: q, correct_option: "", confidence: 0, status: "missing", section: "General", points: 1 });
    }
  }
  checked.sort((a, b) => a.question_number - b.question_number);

  const uncertainCount = checked.filter((c) => c.status !== "verified").length;
  return {
    verified: uncertainCount === 0 && checked.length > 0,
    uncertainCount,
    total_questions: checked.length,
    warnings: Array.from(new Set(warnings)),
    questions: checked,
  };
}

async function summarizeAnalyticsWithGroq(analytics, examName = "All Examinations", opts = {}) {
  const payload = {
    examName,
    evaluated: analytics.count,
    meanPct: analytics.avgPct,
    medianPct: analytics.medianPct,
    highPct: analytics.highPct,
    lowPct: analytics.lowPct,
    passRate: analytics.passRate,
    pendingReviews: analytics.pendingReviewCount || 0,
    subjectPerformance: analytics.subjectPerformance || [],
    hardestQuestions: (analytics.itemAnalysis || [])
      .slice()
      .sort((a, b) => a.accuracyPct - b.accuracyPct)
      .slice(0, 8)
      .map((q) => ({ q: q.q, section: q.section, accuracyPct: q.accuracyPct, wrong: q.wrong, blank: q.blank })),
  };

  const reply = await callGroqChat(
    [
      {
        role: "system",
        content:
          "You are an educational assessment analyst. Summarize exam statistics clearly in 4-6 concise bullet points based strictly on the provided numbers. Do not invent any statistics.",
      },
      { role: "user", content: `Analyze these persisted exam metrics:\n${JSON.stringify(payload, null, 2)}` },
    ],
    { ...opts, maxTokens: 600 }
  );

  return { summary: reply.content.trim(), model: reply.model };
}

module.exports = {
  getGroqConfig,
  callGroqChat,
  validateGroqKeyExtractionSchema,
  extractAnswerKeyWithGroq,
  verifyAnswerKeyLocally,
  summarizeAnalyticsWithGroq,
};
