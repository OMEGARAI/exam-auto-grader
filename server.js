const express = require("express");
const fs = require("fs");
const path = require("path");
const { initDb, isPostgres } = require("./src/db");
const { securityHeaders, createRateLimiter, attachSession } = require("./src/security");
const { getGroqConfig } = require("./src/groqService");
const authRoutes = require("./src/routes/auth");
const examRoutes = require("./src/routes/exams");
const gradingRoutes = require("./src/routes/grading");

async function createApp(options = {}) {
  await initDb(options.dbPath);

  const app = express();
  const OMR_SERVICE_URL = process.env.OMR_SERVICE_URL || "http://127.0.0.1:8001";

  app.set("trust proxy", 1);
  app.disable("x-powered-by");
  app.use(securityHeaders);
  app.use(createRateLimiter({ windowMs: 60_000, max: options.rateLimitMax || 300 }));
  app.use(express.json({ limit: "5mb" }));
  app.use(attachSession);

  // Serve ONLY public frontend directory (never expose data/, src/, or server.js)
  app.use(express.static(path.join(__dirname, "public")));

  app.get("/api/health", async (req, res) => {
    let omrOk = false;
    try {
      const r = await fetch(`${OMR_SERVICE_URL}/health`, { signal: AbortSignal.timeout(1200) });
      omrOk = r.ok;
    } catch {
      omrOk = false;
    }
    res.json({
      ok: true,
      database: isPostgres() ? "postgres" : "sqlite",
      omrServiceOnline: omrOk,
      groqConfigured: getGroqConfig().configured,
      groqModel: getGroqConfig().model,
      timestamp: new Date().toISOString(),
    });
  });

  app.use("/api/auth", authRoutes);
  app.use("/api", examRoutes);
  app.use("/api", gradingRoutes);

  // Centralized error handler
  app.use((err, req, res, next) => {
    const status = err.status || (err.code === "LIMIT_FILE_SIZE" ? 413 : 500);
    const message =
      err.code === "LIMIT_FILE_SIZE"
        ? "File exceeds 20MB upload limit"
        : err.message || "Internal server error";
    if (status >= 500) {
      console.error("[ServerError]", err);
    }
    res.status(status).json({ error: message });
  });

  return app;
}

if (require.main === module) {
  const envFile = path.join(__dirname, ".env");
  if (fs.existsSync(envFile) && typeof process.loadEnvFile === "function") {
    try { process.loadEnvFile(envFile); } catch {}
  }
  const PORT = process.env.PORT || 8765;
  const HOST = process.env.HOST || "0.0.0.0";
  createApp()
    .then((app) => {
      app.listen(PORT, HOST, () => {
        console.log(`Exam Auto-Grader Pro backend running at http://${HOST}:${PORT}`);
      });
    })
    .catch((err) => {
      console.error("Failed to start server:", err);
      process.exit(1);
    });
}

module.exports = { createApp };
