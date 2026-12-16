/**
 * Unified Deterministic & Rubric Grading Engine
 * Handles MCQ, Short Answer, Descriptive Rubric, Negative Marking, and Uncertain OMR Flags.
 */

function normalizeText(str) {
  return String(str || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function levenshtein(a, b) {
  const dp = Array.from({ length: a.length + 1 }, () => Array(b.length + 1).fill(0));
  for (let i = 0; i <= a.length; i++) dp[i][0] = i;
  for (let j = 0; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return dp[a.length][b.length];
}

function similarity(a, b) {
  if (!a.length || !b.length) return 0;
  return 1 - levenshtein(a, b) / Math.max(a.length, b.length);
}

/**
 * Score a single question against its Answer Key definition.
 * Respects OMR classifications: BLANK, MULTIPLE_MARKED, AMBIGUOUS, LOW_CONFIDENCE, INVALID.
 */
function scoreQuestion(response, keyItem, options = {}) {
  const matchMode = options.matchMode || "fuzzy";
  const negPenalty = Number(options.negativeMarking) || 0;
  const unansweredMarks = Number(options.unansweredMarks) || 0;
  const maxPoints = Number(keyItem.points) || 1;
  const qType = (keyItem.type || "mcq").toLowerCase();
  const section = keyItem.section || "General";

  const rawStatus = response?.status || response?.classification || (response?.detected ? "CORRECTLY_DETECTED" : "BLANK");
  const classification = response?.classification || rawStatus;
  const detected = response?.detected ?? null;
  const confidence = Number(response?.confidence ?? (detected ? 100 : 0));

  // Do NOT classify uncertain / faint / layout-error OMR responses automatically
  if (["AMBIGUOUS", "LOW_CONFIDENCE", "INVALID", "FAINT_MARK", "UNCERTAIN", "INVALID_LAYOUT"].includes(rawStatus)) {
    return {
      q: keyItem.q,
      section,
      type: qType,
      expected: keyItem.answer,
      detected,
      classification,
      omrStatus: rawStatus,
      confidence,
      fill_percentage: response?.fill_percentage ?? 0,
      bubble_scores: response?.bubble_scores || {},
      earned: 0,
      points: maxPoints,
      status: "uncertain",
      requiresReview: true,
      examinerApproved: false,
    };
  }

  if (["MULTIPLE_MARKED", "MULTIPLE_MARKS"].includes(rawStatus)) {
    return {
      q: keyItem.q,
      section,
      type: qType,
      expected: keyItem.answer,
      detected,
      classification,
      omrStatus: "MULTIPLE_MARKS",
      confidence,
      fill_percentage: response?.fill_percentage ?? 0,
      bubble_scores: response?.bubble_scores || {},
      earned: negPenalty > 0 ? -negPenalty : 0,
      points: maxPoints,
      status: "multiple",
      requiresReview: true,
      examinerApproved: false,
    };
  }

  if (!detected || rawStatus === "BLANK") {
    return {
      q: keyItem.q,
      section,
      type: qType,
      expected: keyItem.answer,
      detected: null,
      classification: "BLANK",
      omrStatus: "BLANK",
      confidence,
      fill_percentage: response?.fill_percentage ?? 0,
      bubble_scores: response?.bubble_scores || {},
      earned: unansweredMarks,
      points: maxPoints,
      status: "blank",
      requiresReview: false,
      examinerApproved: false,
    };
  }

  if (qType === "mcq") {
    const normDet = normalizeText(detected).toUpperCase();
    const normExp = normalizeText(keyItem.answer).toUpperCase();

    // Support multi-option partial credit if expected answer has comma-separated options
    if (normExp.includes(" ") || (keyItem.answer || "").includes(",")) {
      const expSet = new Set(String(keyItem.answer).toUpperCase().split(/[,\s]+/).filter(Boolean));
      const detSet = new Set(String(detected).toUpperCase().split(/[,\s]+/).filter(Boolean));
      const hits = [...detSet].filter((x) => expSet.has(x)).length;
      const wrong = [...detSet].filter((x) => !expSet.has(x)).length;
      if (hits === expSet.size && wrong === 0) {
        return _res("correct", maxPoints, false);
      }
      if (keyItem.partialCredit && hits > 0 && wrong === 0) {
        return _res("partial", Number(((hits / expSet.size) * maxPoints).toFixed(2)), false);
      }
      return _res("wrong", negPenalty > 0 ? -negPenalty : 0, false);
    }

    if (normDet === normExp) {
      return _res("correct", maxPoints, false);
    }
    return _res("wrong", negPenalty > 0 ? -negPenalty : 0, false);
  }

  // Short-answer & Descriptive Rubric evaluation
  const normDet = normalizeText(detected);
  const normExp = normalizeText(keyItem.answer);

  if (qType === "descriptive" && Array.isArray(keyItem.rubric) && keyItem.rubric.length) {
    let earned = 0;
    const rubricBreakdown = keyItem.rubric.map((crit) => {
      const kwList = String(crit.keywords || crit.criterion || "")
        .split(",")
        .map(normalizeText)
        .filter(Boolean);
      const matched = kwList.some((kw) => normDet.includes(kw));
      const pts = matched ? Number(crit.points) || 0 : 0;
      earned += pts;
      return { criterion: crit.criterion, maxPoints: crit.points, earned: pts, matched };
    });
    const status = earned >= maxPoints ? "correct" : earned > 0 ? "partial" : "uncertain";
    return {
      ..._res(status, Math.min(maxPoints, Number(earned.toFixed(2))), true),
      rubricBreakdown,
      aiAssisted: false,
    };
  }

  if (normDet === normExp) return _res("correct", maxPoints, false);
  if (matchMode === "exact") return _res("wrong", 0, false);

  const keywords = String(keyItem.keywords || "")
    .split(",")
    .map(normalizeText)
    .filter(Boolean);

  if (keywords.length) {
    const matched = keywords.filter((kw) => normDet.includes(kw));
    if (matched.length >= Math.max(1, Math.ceil(keywords.length * 0.6)) || (normExp && normDet.includes(normExp))) {
      return _res("correct", maxPoints, false);
    }
    if (matched.length > 0) {
      return _res("partial", Number((maxPoints * 0.5).toFixed(2)), true);
    }
  }

  if (matchMode === "keyword") return _res("wrong", 0, false);

  if (normExp && (normDet.includes(normExp) || normExp.includes(normDet))) {
    return _res("correct", maxPoints, false);
  }
  const sim = similarity(normDet, normExp);
  if (sim >= 0.78) return _res("correct", maxPoints, false);
  if (sim >= 0.5) return _res("partial", Number((maxPoints * 0.5).toFixed(2)), true);
  return _res("wrong", 0, false);

  function _res(status, earned, requiresReview) {
    return {
      q: keyItem.q,
      section,
      type: qType,
      expected: keyItem.answer,
      detected,
      classification,
      omrStatus: rawStatus,
      confidence,
      fill_percentage: response?.fill_percentage ?? 0,
      bubble_scores: response?.bubble_scores || {},
      earned,
      points: maxPoints,
      status,
      requiresReview,
      examinerApproved: false,
    };
  }
}

function gradeSubmission(responses, answerKey, options = {}) {
  const respMap = new Map((responses || []).map((r) => [Number(r.q), r]));
  const results = (answerKey || []).map((keyItem) => {
    const resp = respMap.get(Number(keyItem.q)) || { q: keyItem.q, detected: null, classification: "BLANK", status: "BLANK", confidence: 100 };
    return scoreQuestion(resp, keyItem, options);
  });

  const total = Number(results.reduce((s, r) => s + r.points, 0).toFixed(2));
  const rawEarned = Number(results.reduce((s, r) => s + r.earned, 0).toFixed(2));
  const percentage = total > 0 ? Math.round((rawEarned / total) * 100) : 0;
  const passThreshold = Number(options.passThreshold) || 60;
  const passed = percentage >= passThreshold;
  const grade =
    percentage >= 90 ? "A" : percentage >= 80 ? "B" : percentage >= 70 ? "C" : percentage >= 60 ? "D" : "F";
  const correctCount = results.filter((r) => r.status === "correct").length;
  const incorrectCount = results.filter((r) => r.status === "wrong").length;
  const blankCount = results.filter((r) => r.status === "blank").length;
  const uncertaintyCount = results.filter((r) => r.requiresReview).length;

  // Section-wise summary
  const sectionScores = {};
  for (const r of results) {
    const sec = r.section || "General";
    if (!sectionScores[sec]) {
      sectionScores[sec] = { earned: 0, total: 0, correct: 0, incorrect: 0, blank: 0, uncertain: 0 };
    }
    const ss = sectionScores[sec];
    ss.earned = Number((ss.earned + r.earned).toFixed(2));
    ss.total = Number((ss.total + r.points).toFixed(2));
    if (r.status === "correct") ss.correct++;
    else if (r.status === "wrong") ss.incorrect++;
    else if (r.status === "blank") ss.blank++;
    else if (r.requiresReview) ss.uncertain++;
  }

  return {
    results,
    summary: {
      earned: rawEarned,
      total,
      percentage,
      grade,
      passed,
      passThreshold,
      correctCount,
      incorrectCount,
      blankCount,
      uncertaintyCount,
      sectionScores,
    },
  };
}

module.exports = {
  normalizeText,
  similarity,
  scoreQuestion,
  gradeSubmission,
};
