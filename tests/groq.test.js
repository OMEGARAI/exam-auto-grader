const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
  getGroqConfig,
  callGroqChat,
  validateGroqKeyExtractionSchema,
  extractAnswerKeyWithGroq,
  verifyAnswerKeyLocally,
  summarizeAnalyticsWithGroq,
} = require("../src/groqService");

// Load .env if present for live integration tests without leaking secret
const envPath = path.join(__dirname, "..", ".env");
if (fs.existsSync(envPath) && typeof process.loadEnvFile === "function") {
  try { process.loadEnvFile(envPath); } catch {}
}

describe("Groq AI Integration — Validation, Resilience & Live API", () => {
  it("handles missing API key gracefully without crashing", async () => {
    const cfg = getGroqConfig({ apiKey: "" });
    assert.equal(cfg.configured, false);
    await assert.rejects(
      () => callGroqChat([{ role: "user", content: "hi" }], { apiKey: "" }),
      (err) => err.code === "GROQ_NOT_CONFIGURED"
    );
  });

  it("handles invalid API key (401), timeout, rate-limit (429), and malformed AI responses", async () => {
    await assert.rejects(
      () =>
        callGroqChat([{ role: "user", content: "hi" }], {
          apiKey: "gsk_invalid",
          fetchImpl: async () => new Response("Unauthorized", { status: 401 }),
        }),
      (err) => err.code === "GROQ_AUTH_ERROR" && err.status === 401
    );

    await assert.rejects(
      () =>
        callGroqChat([{ role: "user", content: "hi" }], {
          apiKey: "gsk_test",
          fetchImpl: async () => new Response("Rate limited", { status: 429 }),
        }),
      (err) => err.code === "GROQ_RATE_LIMIT" && err.status === 429
    );

    await assert.rejects(
      () =>
        callGroqChat([{ role: "user", content: "hi" }], {
          apiKey: "gsk_test",
          fetchImpl: async () => {
            const e = new Error("timed out");
            e.name = "TimeoutError";
            throw e;
          },
        }),
      (err) => err.code === "GROQ_TIMEOUT" && err.status === 504
    );

    await assert.rejects(
      () =>
        extractAnswerKeyWithGroq("1. A\n2. B", {
          apiKey: "gsk_test",
          fetchImpl: async () =>
            new Response(JSON.stringify({ choices: [{ message: { content: "NOT JSON {" } }] }), { status: 200 }),
        }),
      (err) => err.code === "GROQ_MALFORMED"
    );
  });

  it("flags incomplete keys and duplicate/conflicting questions without inventing missing answers", () => {
    const out = validateGroqKeyExtractionSchema(
      {
        questions: [
          { question_number: 1, correct_option: "2", confidence: 0.98, status: "verified" },
          { question_number: 1, correct_option: "3", confidence: 0.90, status: "verified" },
          // Q2 missing intentionally
          { question_number: 3, correct_option: "4", confidence: 0.95, status: "verified" },
        ],
        total_questions: 3,
        warnings: [],
      },
      { expectedTotal: 3, allowedOptions: ["1", "2", "3", "4"] }
    );

    assert.equal(out.total_questions, 3);
    assert.equal(out.questions[0].status, "uncertain"); // conflicting duplicate Q1
    assert.equal(out.questions[0].correct_option, "");
    assert.equal(out.questions[1].question_number, 2);
    assert.equal(out.questions[1].status, "missing"); // Q2 flagged missing, never fabricated
    assert.equal(out.questions[1].correct_option, "");
    assert.equal(out.questions[2].status, "verified");
    assert.ok(out.warnings.length >= 2);

    const ver = verifyAnswerKeyLocally(out.questions, { expectedTotal: 3, allowedOptions: ["1", "2", "3", "4"] });
    assert.equal(ver.verified, false);
    assert.equal(ver.uncertainCount, 2);
  });

  it("LIVE GROQ API: extracts structured JSON + handles 200-question answer key + generates analytics summary", async (t) => {
    const cfg = getGroqConfig();
    if (!cfg.configured) {
      t.skip("GROQ_API_KEY not configured in environment");
      return;
    }

    // 1. Live 200-question key extraction test (chunked cleanly)
    const lines200 = [];
    for (let i = 1; i <= 200; i++) {
      const opt = String(((i - 1) % 4) + 1);
      lines200.push(`${i}. ${opt}`);
    }
    const extracted = await extractAnswerKeyWithGroq(lines200.join("\n"), {
      expectedTotal: 200,
      allowedOptions: ["1", "2", "3", "4"],
      timeoutMs: 45000,
    });
    assert.equal(extracted.aiAssisted, true);
    assert.equal(extracted.total_questions, 200);
    const verified200 = extracted.questions.filter((q) => q.status === "verified").length;
    assert.equal(verified200, 200, `Expected 200/200 verified from Groq, got ${verified200}/200`);
    assert.equal(extracted.questions[0].correct_option, "1");
    assert.equal(extracted.questions[199].correct_option, "4");

    // 2. Live analytics summary test
    const summaryRes = await summarizeAnalyticsWithGroq(
      {
        count: 30,
        avgPct: 74,
        medianPct: 76,
        highPct: 96,
        lowPct: 38,
        passRate: 83,
        pendingReviewCount: 2,
        subjectPerformance: [{ subject: "General Science", avgPct: 74 }],
        itemAnalysis: [{ q: 12, section: "Physics", accuracyPct: 32, wrong: 18, blank: 2 }],
      },
      "Raptor Academy Preliminary Test"
    );
    assert.ok(summaryRes.summary.length > 30);
  });
});
