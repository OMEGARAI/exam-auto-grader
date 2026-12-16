/**
 * Answer Key Intelligence Engine
 * Extracts structured questions, options, sections, and marking rules from:
 * - Native text PDFs (via PyMuPDF)
 * - Scanned PDFs & JPG/JPEG/PNG/WebP images (via OpenCV preprocessing + Tesseract.js OCR)
 * - Tabular / multi-column / numbered answer keys
 * Never silently guesses missing or ambiguous questions — flags them as uncertain=true.
 */

const os = require("os");
const { createWorker } = require("tesseract.js");
const { getGroqConfig, extractAnswerKeyWithGroq } = require("./groqService");

const OMR_SERVICE_URL = process.env.OMR_SERVICE_URL || "http://127.0.0.1:8001";

let ocrWorkerPromise = null;
async function getOcrWorker() {
  if (!ocrWorkerPromise) {
    ocrWorkerPromise = createWorker("eng", 1, { cachePath: os.tmpdir() }).catch((err) => {
      ocrWorkerPromise = null;
      throw err;
    });
  }
  return ocrWorkerPromise;
}

function parseAnswerKeyText(rawText, avgConfidence = 100) {
  const lines = String(rawText || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  let currentSection = "General";
  let detectedPosMarks = 1;
  let detectedNegMarks = 0;

  // Detect global marking instructions if present in header
  for (const line of lines.slice(0, 15)) {
    const posMatch = line.match(/(?:positive|marks?|correct)\s*[:=\+]?\s*(\d+(?:\.\d+)?)/i);
    const negMatch = line.match(/(?:negative|penalty|wrong)\s*[:=\-]?\s*(\d+(?:\.\d+)?)/i);
    if (posMatch) detectedPosMarks = parseFloat(posMatch[1]) || 1;
    if (negMatch) detectedNegMarks = parseFloat(negMatch[1]) || 0;
  }

  const foundMap = new Map();
  const sectionsSet = new Set(["General"]);
  const optionTokens = new Set();

  for (const line of lines) {
    // Section heading detection
    const secMatch = line.match(/^(?:section|part|subject)\s*[:\-]?\s*([A-Za-z0-9\s&\-]{1,40})$/i);
    if (secMatch && !/\d+\s*[\.\):\-]\s*[A-E1-5]\b/i.test(line)) {
      currentSection = secMatch[1].trim();
      sectionsSet.add(currentSection);
      continue;
    }

    // Tabular format: "1 | B | 2 | Physics" or "1,B,2"
    const pipeMatch = line.match(/^(\d{1,3})\s*[\|\t,]\s*([A-E1-5](?:\s*,\s*[A-E1-5])?)\s*(?:[\|\t,]\s*(\d+(?:\.\d+)?))?(?:\s*[\|\t,]\s*([A-Za-z0-9\s]+))?$/i);
    if (pipeMatch) {
      const qNum = parseInt(pipeMatch[1], 10);
      const ans = pipeMatch[2].toUpperCase().replace(/\s+/g, "");
      const pts = pipeMatch[3] ? parseFloat(pipeMatch[3]) : detectedPosMarks;
      const sec = pipeMatch[4] ? pipeMatch[4].trim() : currentSection;
      if (qNum >= 1 && qNum <= 500) {
        sectionsSet.add(sec);
        ans.split(",").forEach((o) => optionTokens.add(o));
        foundMap.set(qNum, {
          q: qNum,
          type: "mcq",
          answer: ans,
          points: pts,
          section: sec,
          keywords: "",
          uncertain: avgConfidence < 55,
          reason: avgConfidence < 55 ? "Low OCR confidence" : "",
        });
        continue;
      }
    }

    // Multi-column or single-line Q->Option matches: "1. B  2. (D)  3) [A]  Q4: C  5=2"
    const pairRegex = /(?:^|\s)(?:Q\.?\s*)?(\d{1,3})\s*(?:[\.\):\-\s=]+)\s*[\(\[]?([A-E1-5])[\)\]]?(?=\s|$|[,\|])(?:\s*\((\d+(?:\.\d+)?)\s*(?:m|pts?)?\))?/gi;
    let m;
    let matchedOnLine = 0;
    while ((m = pairRegex.exec(line)) !== null) {
      const qNum = parseInt(m[1], 10);
      const ans = m[2].toUpperCase();
      const pts = m[3] ? parseFloat(m[3]) : detectedPosMarks;
      if (qNum >= 1 && qNum <= 500) {
        matchedOnLine++;
        optionTokens.add(ans);
        // Flag conflict if same question appears twice with different answers
        if (foundMap.has(qNum) && foundMap.get(qNum).answer !== ans) {
          foundMap.set(qNum, {
            ...foundMap.get(qNum),
            answer: "",
            uncertain: true,
            reason: `Conflicting answers extracted (${foundMap.get(qNum).answer} vs ${ans})`,
          });
        } else {
          foundMap.set(qNum, {
            q: qNum,
            type: "mcq",
            answer: ans,
            points: pts,
            section: currentSection,
            keywords: "",
            uncertain: avgConfidence < 55,
            reason: avgConfidence < 55 ? "Low OCR confidence" : "",
          });
        }
      }
    }

    // Check if line mentions a question number with unreadable/missing option (e.g. "14. ?")
    if (matchedOnLine === 0) {
      const unkMatch = line.match(/^(?:Q\.?\s*)?(\d{1,3})\s*[\.\):\-]\s*(.+)$/i);
      if (unkMatch) {
        const qNum = parseInt(unkMatch[1], 10);
        const rawAns = unkMatch[2].trim();
        if (qNum >= 1 && qNum <= 500) {
          const isQuestionMark = /^[?\-_]+$/.test(rawAns);
          foundMap.set(qNum, {
            q: qNum,
            type: isQuestionMark ? "mcq" : "short",
            answer: isQuestionMark ? "" : rawAns,
            points: detectedPosMarks,
            section: currentSection,
            keywords: isQuestionMark ? "" : rawAns.toLowerCase(),
            uncertain: isQuestionMark || avgConfidence < 60,
            reason: isQuestionMark ? "Unreadable option in source document" : avgConfidence < 60 ? "Low OCR confidence" : "",
          });
        }
      }
    }
  }

  // Fallback pass for stacked PDF table cells ("1\nB\n2\nD") & horizontal row-pairs ("1 2 3 4\nB D A C")
  if (foundMap.size === 0) {
    for (let i = 0; i < lines.length - 1; i++) {
      // Stacked cells: line[i] = "1", line[i+1] = "B" or "(2)"
      const qOnly = lines[i].match(/^(?:Q\.?\s*)?(\d{1,3})\s*[\.\):]?$/i);
      const aOnly = lines[i + 1].match(/^[\(\[]?\s*([A-E1-5])\s*[\)\]]?$/i);
      if (qOnly && aOnly) {
        const qNum = parseInt(qOnly[1], 10);
        const ans = aOnly[1].toUpperCase();
        if (qNum >= 1 && qNum <= 500) {
          optionTokens.add(ans);
          foundMap.set(qNum, {
            q: qNum,
            type: "mcq",
            answer: ans,
            points: detectedPosMarks,
            section: currentSection,
            keywords: "",
            uncertain: avgConfidence < 55,
            reason: avgConfidence < 55 ? "Low OCR confidence" : "",
          });
          i++;
          continue;
        }
      }

      // Horizontal row pairs: line[i] = "1 2 3 4 5", line[i+1] = "B D A C B"
      const rowNums = lines[i].split(/\s+/).filter((t) => /^\d{1,3}$/.test(t));
      const rowOpts = lines[i + 1].split(/\s+/).map((t) => t.replace(/^[\(\[]|[\)\]]$/g, "").toUpperCase());
      if (rowNums.length >= 3 && rowNums.length === rowOpts.length && rowOpts.every((o) => /^[A-E1-5]$/.test(o))) {
        rowNums.forEach((nStr, idx) => {
          const qNum = parseInt(nStr, 10);
          const ans = rowOpts[idx];
          if (qNum >= 1 && qNum <= 500) {
            optionTokens.add(ans);
            foundMap.set(qNum, {
              q: qNum,
              type: "mcq",
              answer: ans,
              points: detectedPosMarks,
              section: currentSection,
              keywords: "",
              uncertain: avgConfidence < 55,
              reason: avgConfidence < 55 ? "Low OCR confidence" : "",
            });
          }
        });
        i++;
      }
    }
  }

  // Fill sequence gaps as explicitly uncertain (never fabricate missing answers)
  const nums = Array.from(foundMap.keys()).sort((a, b) => a - b);
  if (nums.length > 0) {
    const maxQ = nums[nums.length - 1];
    if (maxQ <= 250) {
      for (let q = 1; q <= maxQ; q++) {
        if (!foundMap.has(q)) {
          foundMap.set(q, {
            q,
            type: "mcq",
            answer: "",
            points: detectedPosMarks,
            section: "General",
            keywords: "",
            uncertain: true,
            reason: "Missing from extracted key — manual entry required",
          });
        }
      }
    }
  }

  const questions = Array.from(foundMap.values()).sort((a, b) => a.q - b.q);
  const usesDigits = Array.from(optionTokens).some((o) => /^[1-5]$/.test(o));
  const detectedOptions = usesDigits ? ["1", "2", "3", "4"] : optionTokens.has("E") ? ["A", "B", "C", "D", "E"] : ["A", "B", "C", "D"];

  return {
    questions,
    totalQuestions: questions.length,
    detectedOptions,
    sections: Array.from(sectionsSet),
    positiveMarks: detectedPosMarks,
    negativeMarks: detectedNegMarks,
    uncertainCount: questions.filter((q) => q.uncertain || !q.answer).length,
    rawText,
  };
}

async function extractAnswerKeyFromFile(buffer, filename = "", options = {}) {
  const isPdf = filename.toLowerCase().endsWith(".pdf") || buffer.subarray(0, 4).toString("ascii") === "%PDF";
  let parsed = null;
  let sourceType = "image_ocr";
  let pageCount = 1;
  let ocrConfidence = null;

  if (isPdf) {
    try {
      const fd = new FormData();
      fd.append("file", new Blob([buffer], { type: "application/pdf" }), filename || "key.pdf");
      const res = await fetch(`${OMR_SERVICE_URL}/omr/extract-pdf-text`, { method: "POST", body: fd });
      if (res.ok) {
        let data = await res.json();
        pageCount = data.page_count || 1;
        if (data.text && data.text.trim().length > 15) {
          parsed = parseAnswerKeyText(data.text, 98);
          sourceType = "pdf_text";
          ocrConfidence = 98;
        }
        // If native text yielded 0 questions (e.g. scanned PDF with header watermark), force raster OCR
        if ((!parsed || parsed.questions.length === 0) && (!Array.isArray(data.page_images) || !data.page_images.length)) {
          const fdImg = new FormData();
          fdImg.append("file", new Blob([buffer], { type: "application/pdf" }), filename || "key.pdf");
          fdImg.append("force_images", "true");
          const resImg = await fetch(`${OMR_SERVICE_URL}/omr/extract-pdf-text`, { method: "POST", body: fdImg });
          if (resImg.ok) data = await resImg.json();
        }
        if ((!parsed || parsed.questions.length === 0) && Array.isArray(data.page_images) && data.page_images.length) {
          const worker = await getOcrWorker();
          let combined = "";
          let confSum = 0;
          for (const dataUrl of data.page_images) {
            const b64 = dataUrl.split(",")[1];
            const out = await worker.recognize(Buffer.from(b64, "base64"));
            combined += "\n" + (out.data.text || "");
            confSum += out.data.confidence || 0;
          }
          ocrConfidence = Math.round(confSum / data.page_images.length);
          const ocrParsed = parseAnswerKeyText(combined, ocrConfidence);
          if (ocrParsed.questions.length > 0 || !parsed || !parsed.rawText) {
            parsed = ocrParsed;
          } else {
            // Preserve both native + OCR text so Groq has full context
            parsed = { ...ocrParsed, rawText: `${parsed.rawText}\n${combined}`.trim() };
          }
          sourceType = "pdf_ocr";
        }
      }
    } catch (err) {
      throw new Error(`PDF answer key extraction failed (is Python OMR service running?): ${err.message}`);
    }
  } else {
    let ocrInput = buffer;
    try {
      const fd = new FormData();
      fd.append("file", new Blob([buffer]), filename || "key.png");
      const pre = await fetch(`${OMR_SERVICE_URL}/omr/preprocess`, { method: "POST", body: fd });
      if (pre.ok) {
        const preData = await pre.json();
        if (preData.preprocessed_image) {
          ocrInput = Buffer.from(preData.preprocessed_image.split(",")[1], "base64");
        }
      }
    } catch {
      // Fallback to raw image buffer
    }

    const worker = await getOcrWorker();
    const out = await worker.recognize(ocrInput);
    ocrConfidence = Math.round(out.data.confidence || 0);
    parsed = parseAnswerKeyText(out.data.text || "", ocrConfidence);
  }

  if (!parsed) {
    parsed = parseAnswerKeyText("", 0);
  }

  // Optional Groq AI Extraction Assistance (never mandatory, strictly schema-validated)
  const groqCfg = getGroqConfig();
  let aiAssisted = false;
  let groqModel = null;
  let groqError = null;
  let warnings = [];

  if (groqCfg.configured && options.useGroq !== false && parsed.rawText && parsed.rawText.trim().length > 0) {
    try {
      const groqOut = await extractAnswerKeyWithGroq(parsed.rawText, {
        expectedTotal: options.expectedTotal,
        allowedOptions: options.allowedOptions,
      });
      if (groqOut.questions.length > 0) {
        aiAssisted = true;
        groqModel = groqOut.model;
        warnings = groqOut.warnings || [];
        const mapped = groqOut.questions.map((gq) => ({
          q: gq.question_number,
          type: "mcq",
          answer: gq.correct_option,
          points: gq.points || parsed.positiveMarks || 1,
          section: gq.section || "General",
          keywords: "",
          confidence: gq.confidence,
          aiStatus: gq.status,
          uncertain: gq.status !== "verified" || !gq.correct_option,
          reason: gq.status !== "verified" ? `AI status: ${gq.status}` : "",
          aiExtracted: true,
          adminConfirmed: false,
        }));
        const optsSet = new Set(mapped.map((m) => m.answer).filter(Boolean));
        const usesDigits = Array.from(optsSet).some((o) => /^[1-5]$/.test(o));
        return {
          ...parsed,
          questions: mapped,
          totalQuestions: mapped.length,
          detectedOptions: usesDigits ? ["1", "2", "3", "4"] : optsSet.has("E") ? ["A", "B", "C", "D", "E"] : ["A", "B", "C", "D"],
          uncertainCount: mapped.filter((q) => q.uncertain).length,
          warnings,
          aiAssisted,
          groqModel,
          groqError,
          sourceType,
          pageCount,
          ocrConfidence,
        };
      }
    } catch (err) {
      groqError = err.message;
    }
  }

  return {
    ...parsed,
    warnings,
    aiAssisted,
    groqModel,
    groqError,
    sourceType,
    pageCount,
    ocrConfidence,
  };
}

module.exports = {
  parseAnswerKeyText,
  extractAnswerKeyFromFile,
};
