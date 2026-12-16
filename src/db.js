/**
 * Dual-Engine Persistence Layer (SQLite via node:sqlite + PostgreSQL via pg)
 * - Uses PostgreSQL when DATABASE_URL is set (and no explicit local dbPath override is passed)
 * - Uses SQLite WAL mode for local development & isolated automated tests
 * - Versioned Migrations + Foreign Key enforcement + AsyncLocalStorage transactions
 */

const fs = require("fs");
const path = require("path");
const { AsyncLocalStorage } = require("node:async_hooks");
const { DatabaseSync } = require("node:sqlite");
const { Pool, types } = require("pg");
const { hashPassword, ROLES } = require("./security");

// Parse PostgreSQL int8 (COUNT/SUM) as JS Number to match SQLite behavior
types.setTypeParser(20, (val) => (val === null ? null : parseInt(val, 10)));

const DATA_DIR = path.join(__dirname, "..", "data");
const UPLOADS_DIR = path.join(DATA_DIR, "uploads");
const BACKUP_DIR = path.join(DATA_DIR, "backups");
const LEGACY_JSON_FILE = path.join(DATA_DIR, "db.json");
const DEFAULT_DB_FILE = path.join(DATA_DIR, "exam_grader.db");

const txStore = new AsyncLocalStorage();
let dbInstance = null;
let initPromise = null;

function convertPlaceholders(sql) {
  let out = "";
  let idx = 1;
  let inSingleQuote = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "'") {
      out += ch;
      if (inSingleQuote && sql[i + 1] === "'") {
        out += "'";
        i++;
      } else {
        inSingleQuote = !inSingleQuote;
      }
    } else if (ch === "?" && !inSingleQuote) {
      out += "$" + idx++;
    } else {
      out += ch;
    }
  }
  return out;
}

function createSqliteAdapter(dbPath) {
  const raw = new DatabaseSync(dbPath);
  raw.exec("PRAGMA journal_mode = WAL;");
  raw.exec("PRAGMA foreign_keys = ON;");

  const adapter = {
    isPostgres: false,
    __dbPath: dbPath,
    __raw: raw,
    async get(sql, ...params) {
      return raw.prepare(sql).get(...params);
    },
    async all(sql, ...params) {
      return raw.prepare(sql).all(...params);
    },
    async run(sql, ...params) {
      const info = raw.prepare(sql).run(...params);
      return { changes: Number(info?.changes ?? 0) };
    },
    async exec(sql) {
      raw.exec(sql);
    },
    async tx(fn) {
      if (txStore.getStore()?.sqliteTx) {
        return fn(adapter);
      }
      raw.exec("BEGIN;");
      try {
        const res = await txStore.run({ sqliteTx: true }, () => fn(adapter));
        raw.exec("COMMIT;");
        return res;
      } catch (err) {
        try { raw.exec("ROLLBACK;"); } catch {}
        throw err;
      }
    },
    async close() {
      raw.close();
    },
  };
  return adapter;
}

function createPgAdapter(connectionString) {
  const useSsl = process.env.PGSSLMODE !== "disable";
  const pool = new Pool({
    connectionString,
    max: Number(process.env.PG_POOL_MAX) || 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 15000,
    ssl: useSsl ? { rejectUnauthorized: false } : false,
  });

  const runner = () => txStore.getStore()?.pgClient || pool;

  const adapter = {
    isPostgres: true,
    __dbPath: "postgres",
    __pool: pool,
    async get(sql, ...params) {
      const res = await runner().query(convertPlaceholders(sql), params);
      return res.rows[0];
    },
    async all(sql, ...params) {
      const res = await runner().query(convertPlaceholders(sql), params);
      return res.rows;
    },
    async run(sql, ...params) {
      const res = await runner().query(convertPlaceholders(sql), params);
      return { changes: Number(res.rowCount ?? 0) };
    },
    async exec(sql) {
      await runner().query(sql);
    },
    async tx(fn) {
      if (txStore.getStore()?.pgClient) {
        return fn(adapter);
      }
      const client = await pool.connect();
      await client.query("BEGIN");
      try {
        const res = await txStore.run({ pgClient: client }, () => fn(adapter));
        await client.query("COMMIT");
        return res;
      } catch (err) {
        try { await client.query("ROLLBACK"); } catch {}
        throw err;
      } finally {
        client.release();
      }
    },
    async close() {
      await pool.end();
    },
  };
  return adapter;
}

async function ensureColumn(db, table, colName, colDef) {
  if (db.isPostgres) {
    await db.exec(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${colName} ${colDef};`);
    return;
  }
  const cols = (await db.all(`PRAGMA table_info(${table})`)).map((c) => c.name);
  if (!cols.includes(colName)) {
    await db.exec(`ALTER TABLE ${table} ADD COLUMN ${colName} ${colDef};`);
  }
}

async function initDb(dbPath) {
  const usePg = !dbPath && Boolean(process.env.DATABASE_URL);
  const targetKey = usePg ? `pg:${process.env.DATABASE_URL}` : (dbPath || process.env.DB_PATH || DEFAULT_DB_FILE);

  if (dbInstance && dbInstance.__targetKey === targetKey) return dbInstance;
  if (initPromise && initPromise.__targetKey === targetKey) return initPromise;

  const runInit = async () => {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR, { recursive: true });
    if (!fs.existsSync(BACKUP_DIR)) fs.mkdirSync(BACKUP_DIR, { recursive: true });

    const db = usePg
      ? createPgAdapter(process.env.DATABASE_URL)
      : createSqliteAdapter(targetKey);
    db.__targetKey = targetKey;

    await runMigrations(db);
    await seedDefaults(db);
    await migrateLegacyJsonIfNeeded(db);
    await seedRaptorSampleExam(db);

    dbInstance = db;
    return db;
  };

  initPromise = runInit();
  initPromise.__targetKey = targetKey;
  try {
    return await initPromise;
  } finally {
    initPromise = null;
  }
}

function getDb() {
  if (!dbInstance) {
    throw new Error("Database not initialized. Call await initDb() at startup.");
  }
  return dbInstance;
}

function isPostgres() {
  return Boolean(dbInstance?.isPostgres);
}

async function runMigrations(db) {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);

  const applied = new Set(
    (await db.all("SELECT version FROM schema_migrations")).map((r) => Number(r.version))
  );

  if (!applied.has(1)) {
    await db.tx(async (tx) => {
      await tx.exec(`
        CREATE TABLE IF NOT EXISTS roles (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          description TEXT
        );

        CREATE TABLE IF NOT EXISTS institutions (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          code TEXT UNIQUE,
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS departments (
          id TEXT PRIMARY KEY,
          institution_id TEXT NOT NULL REFERENCES institutions(id) ON DELETE CASCADE,
          name TEXT NOT NULL,
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS classes (
          id TEXT PRIMARY KEY,
          department_id TEXT NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
          name TEXT NOT NULL,
          academic_year TEXT,
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS users (
          id TEXT PRIMARY KEY,
          username TEXT UNIQUE NOT NULL,
          full_name TEXT NOT NULL,
          email TEXT,
          role TEXT NOT NULL REFERENCES roles(id),
          institution_id TEXT REFERENCES institutions(id) ON DELETE SET NULL,
          department_id TEXT REFERENCES departments(id) ON DELETE SET NULL,
          password_hash TEXT NOT NULL,
          active INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS subjects (
          id TEXT PRIMARY KEY,
          institution_id TEXT REFERENCES institutions(id) ON DELETE CASCADE,
          code TEXT NOT NULL,
          name TEXT NOT NULL,
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS students (
          id TEXT PRIMARY KEY,
          institution_id TEXT REFERENCES institutions(id) ON DELETE CASCADE,
          class_id TEXT REFERENCES classes(id) ON DELETE SET NULL,
          roll_number TEXT NOT NULL,
          full_name TEXT NOT NULL,
          email TEXT,
          created_at TEXT NOT NULL,
          UNIQUE(institution_id, roll_number)
        );

        CREATE TABLE IF NOT EXISTS omr_templates (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          question_count INTEGER NOT NULL DEFAULT 20,
          options_json TEXT NOT NULL DEFAULT '["A","B","C","D"]',
          calibration_json TEXT NOT NULL DEFAULT '{}',
          layout_json TEXT NOT NULL DEFAULT '{}',
          created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS examinations (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          subject_id TEXT REFERENCES subjects(id) ON DELETE SET NULL,
          class_id TEXT REFERENCES classes(id) ON DELETE SET NULL,
          omr_template_id TEXT REFERENCES omr_templates(id) ON DELETE SET NULL,
          pass_threshold REAL NOT NULL DEFAULT 60,
          negative_marking REAL NOT NULL DEFAULT 0,
          match_mode TEXT NOT NULL DEFAULT 'fuzzy',
          exam_date TEXT,
          created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS questions (
          id TEXT PRIMARY KEY,
          exam_id TEXT NOT NULL REFERENCES examinations(id) ON DELETE CASCADE,
          q_num INTEGER NOT NULL,
          q_type TEXT NOT NULL DEFAULT 'mcq',
          expected_answer TEXT NOT NULL,
          points REAL NOT NULL DEFAULT 1,
          keywords TEXT DEFAULT '',
          rubric_json TEXT DEFAULT '[]',
          partial_credit INTEGER NOT NULL DEFAULT 0,
          UNIQUE(exam_id, q_num)
        );

        CREATE TABLE IF NOT EXISTS answer_keys (
          id TEXT PRIMARY KEY,
          exam_id TEXT NOT NULL REFERENCES examinations(id) ON DELETE CASCADE,
          version INTEGER NOT NULL DEFAULT 1,
          key_json TEXT NOT NULL,
          created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS submissions (
          id TEXT PRIMARY KEY,
          exam_id TEXT NOT NULL REFERENCES examinations(id) ON DELETE CASCADE,
          student_id TEXT REFERENCES students(id) ON DELETE SET NULL,
          student_name TEXT NOT NULL,
          student_roll TEXT NOT NULL DEFAULT '-',
          set_code TEXT,
          earned REAL NOT NULL DEFAULT 0,
          total REAL NOT NULL DEFAULT 0,
          percentage REAL NOT NULL DEFAULT 0,
          grade TEXT NOT NULL DEFAULT 'F',
          passed INTEGER NOT NULL DEFAULT 0,
          uncertainty_count INTEGER NOT NULL DEFAULT 0,
          alignment_method TEXT DEFAULT 'ocr',
          image_hash TEXT,
          graded_by TEXT REFERENCES users(id) ON DELETE SET NULL,
          graded_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS responses (
          id TEXT PRIMARY KEY,
          submission_id TEXT NOT NULL REFERENCES submissions(id) ON DELETE CASCADE,
          q_num INTEGER NOT NULL,
          detected_answer TEXT,
          classification TEXT NOT NULL DEFAULT 'ANSWERED',
          confidence REAL NOT NULL DEFAULT 100,
          fill_percentage REAL NOT NULL DEFAULT 0,
          bubble_scores_json TEXT DEFAULT '{}'
        );

        CREATE TABLE IF NOT EXISTS grading_results (
          id TEXT PRIMARY KEY,
          submission_id TEXT NOT NULL REFERENCES submissions(id) ON DELETE CASCADE,
          q_num INTEGER NOT NULL,
          q_type TEXT NOT NULL DEFAULT 'mcq',
          expected_answer TEXT,
          earned REAL NOT NULL DEFAULT 0,
          max_points REAL NOT NULL DEFAULT 1,
          status TEXT NOT NULL DEFAULT 'wrong',
          requires_review INTEGER NOT NULL DEFAULT 0,
          examiner_approved INTEGER NOT NULL DEFAULT 0,
          ai_assisted INTEGER NOT NULL DEFAULT 0,
          rubric_breakdown_json TEXT DEFAULT '[]'
        );

        CREATE TABLE IF NOT EXISTS manual_overrides (
          id TEXT PRIMARY KEY,
          submission_id TEXT NOT NULL REFERENCES submissions(id) ON DELETE CASCADE,
          q_num INTEGER NOT NULL,
          old_detected TEXT,
          new_detected TEXT,
          old_status TEXT,
          new_status TEXT NOT NULL,
          old_earned REAL,
          new_earned REAL NOT NULL,
          reason TEXT DEFAULT '',
          overridden_by TEXT REFERENCES users(id) ON DELETE SET NULL,
          overridden_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS audit_logs (
          id TEXT PRIMARY KEY,
          user_id TEXT,
          username TEXT,
          action TEXT NOT NULL,
          resource TEXT NOT NULL,
          details_json TEXT DEFAULT '{}',
          ip_address TEXT,
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS app_settings (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_submissions_exam ON submissions(exam_id);
        CREATE INDEX IF NOT EXISTS idx_submissions_hash ON submissions(image_hash);
        CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(created_at);
      `);

      await tx.run(
        "INSERT INTO schema_migrations (version, name, applied_at) VALUES (1, 'initial_schema', ?)",
        new Date().toISOString()
      );
    });
  }

  if (!applied.has(2)) {
    await db.tx(async (tx) => {
      await tx.exec(`
        CREATE TABLE IF NOT EXISTS subscription_plans (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          max_exams INTEGER NOT NULL DEFAULT 25,
          max_sheets_per_month INTEGER NOT NULL DEFAULT 2000,
          max_users INTEGER NOT NULL DEFAULT 10,
          price_monthly REAL NOT NULL DEFAULT 0
        );

        CREATE TABLE IF NOT EXISTS organizations (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          slug TEXT UNIQUE NOT NULL,
          plan_id TEXT NOT NULL DEFAULT 'plan-starter' REFERENCES subscription_plans(id),
          settings_json TEXT NOT NULL DEFAULT '{}',
          active INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS memberships (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
          role TEXT NOT NULL REFERENCES roles(id),
          created_at TEXT NOT NULL,
          UNIQUE(user_id, organization_id)
        );

        CREATE TABLE IF NOT EXISTS upload_batches (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
          exam_id TEXT NOT NULL REFERENCES examinations(id) ON DELETE CASCADE,
          template_id TEXT,
          status TEXT NOT NULL DEFAULT 'queued',
          total_sheets INTEGER NOT NULL DEFAULT 0,
          processed_sheets INTEGER NOT NULL DEFAULT 0,
          failed_sheets INTEGER NOT NULL DEFAULT 0,
          created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
          created_at TEXT NOT NULL,
          completed_at TEXT
        );

        CREATE TABLE IF NOT EXISTS uploaded_sheets (
          id TEXT PRIMARY KEY,
          batch_id TEXT REFERENCES upload_batches(id) ON DELETE CASCADE,
          organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
          exam_id TEXT NOT NULL REFERENCES examinations(id) ON DELETE CASCADE,
          submission_id TEXT REFERENCES submissions(id) ON DELETE SET NULL,
          original_filename TEXT NOT NULL,
          stored_path TEXT NOT NULL,
          annotated_path TEXT,
          image_hash TEXT,
          page_number INTEGER NOT NULL DEFAULT 1,
          status TEXT NOT NULL DEFAULT 'queued',
          error_message TEXT,
          created_at TEXT NOT NULL,
          processed_at TEXT
        );

        CREATE TABLE IF NOT EXISTS review_records (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
          submission_id TEXT NOT NULL REFERENCES submissions(id) ON DELETE CASCADE,
          q_num INTEGER NOT NULL,
          reviewer_id TEXT REFERENCES users(id) ON DELETE SET NULL,
          decision TEXT NOT NULL,
          notes TEXT DEFAULT '',
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS usage_records (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
          metric TEXT NOT NULL,
          delta INTEGER NOT NULL DEFAULT 1,
          period_ym TEXT NOT NULL,
          recorded_at TEXT NOT NULL
        );
      `);

      await ensureColumn(tx, "users", "organization_id", "TEXT DEFAULT 'org-default'");
      await ensureColumn(tx, "students", "organization_id", "TEXT DEFAULT 'org-default'");
      await ensureColumn(tx, "omr_templates", "organization_id", "TEXT DEFAULT 'org-default'");
      await ensureColumn(tx, "examinations", "organization_id", "TEXT DEFAULT 'org-default'");
      await ensureColumn(tx, "examinations", "status", "TEXT NOT NULL DEFAULT 'published'");
      await ensureColumn(tx, "examinations", "unanswered_marks", "REAL NOT NULL DEFAULT 0");
      await ensureColumn(tx, "examinations", "auto_finalize_uncertain", "INTEGER NOT NULL DEFAULT 0");
      await ensureColumn(tx, "examinations", "sections_json", "TEXT DEFAULT '[]'");
      await ensureColumn(tx, "questions", "section", "TEXT NOT NULL DEFAULT 'General'");
      await ensureColumn(tx, "submissions", "organization_id", "TEXT DEFAULT 'org-default'");
      await ensureColumn(tx, "submissions", "review_status", "TEXT NOT NULL DEFAULT 'approved'");
      await ensureColumn(tx, "submissions", "original_path", "TEXT");
      await ensureColumn(tx, "submissions", "annotated_path", "TEXT");
      await ensureColumn(tx, "submissions", "correct_count", "INTEGER NOT NULL DEFAULT 0");
      await ensureColumn(tx, "submissions", "incorrect_count", "INTEGER NOT NULL DEFAULT 0");
      await ensureColumn(tx, "submissions", "blank_count", "INTEGER NOT NULL DEFAULT 0");
      await ensureColumn(tx, "submissions", "section_scores_json", "TEXT DEFAULT '{}'");
      await ensureColumn(tx, "grading_results", "section", "TEXT NOT NULL DEFAULT 'General'");
      await ensureColumn(tx, "audit_logs", "organization_id", "TEXT DEFAULT 'org-default'");

      await tx.exec(`
        CREATE INDEX IF NOT EXISTS idx_exams_org ON examinations(organization_id);
        CREATE INDEX IF NOT EXISTS idx_subs_org ON submissions(organization_id);
        CREATE INDEX IF NOT EXISTS idx_batches_org ON upload_batches(organization_id);
        CREATE INDEX IF NOT EXISTS idx_sheets_batch ON uploaded_sheets(batch_id);
        CREATE INDEX IF NOT EXISTS idx_usage_org_period ON usage_records(organization_id, period_ym, metric);
      `);

      await tx.run(
        "INSERT INTO schema_migrations (version, name, applied_at) VALUES (2, 'multi_tenant_saas', ?)",
        new Date().toISOString()
      );
    });
  }
}

async function seedDefaults(db) {
  const now = new Date().toISOString();
  const roleDefs = [
    [ROLES.SUPER_ADMIN, "Super Admin", "Full multi-tenant platform control"],
    [ROLES.ORG_ADMIN, "Organization Admin", "Manage organization exams, users, and subscription"],
    [ROLES.INSTITUTION_ADMIN, "Institution Admin", "Manage institution exams, teachers, and students"],
    [ROLES.EXAMINER, "Examiner", "Create exams, upload keys, and grade sheets"],
    [ROLES.TEACHER, "Teacher / Examiner", "Create exams, grade sheets, and override marks"],
    [ROLES.REVIEWER, "Reviewer", "Review and approve uncertain OMR responses"],
    [ROLES.STUDENT, "Student", "View own published results"],
  ];
  for (const r of roleDefs) {
    await db.run("INSERT INTO roles (id, name, description) VALUES (?, ?, ?) ON CONFLICT DO NOTHING", ...r);
  }

  // Seed SaaS Subscription Plans & Default Organization
  await db.run(
    "INSERT INTO subscription_plans (id, name, max_exams, max_sheets_per_month, max_users, price_monthly) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING",
    "plan-free", "Free Starter", 5, 250, 3, 0
  );
  await db.run(
    "INSERT INTO subscription_plans (id, name, max_exams, max_sheets_per_month, max_users, price_monthly) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING",
    "plan-starter", "Academy Pro", 100, 10000, 25, 49
  );
  await db.run(
    "INSERT INTO subscription_plans (id, name, max_exams, max_sheets_per_month, max_users, price_monthly) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING",
    "plan-enterprise", "Enterprise", 1000, 250000, 250, 199
  );

  await db.run(
    "INSERT INTO organizations (id, name, slug, plan_id, settings_json, active, created_at) VALUES ('org-default', 'Raptor Academy Organization', 'raptor-academy', 'plan-starter', '{}', 1, ?) ON CONFLICT DO NOTHING",
    now
  );

  const instCount = (await db.get("SELECT COUNT(*) AS c FROM institutions")).c;
  if (instCount === 0) {
    await db.run("INSERT INTO institutions (id, name, code, created_at) VALUES (?, ?, ?, ?)",
      "inst-default", "Default Academy", "DEFAULT", now
    );
    await db.run("INSERT INTO departments (id, institution_id, name, created_at) VALUES (?, ?, ?, ?)",
      "dept-sci", "inst-default", "Science & Mathematics", now
    );
    await db.run("INSERT INTO classes (id, department_id, name, academic_year, created_at) VALUES (?, ?, ?, ?, ?)",
      "class-10a", "dept-sci", "Grade 10 - Section A", "2026-2027", now
    );
    await db.run("INSERT INTO subjects (id, institution_id, code, name, created_at) VALUES (?, ?, ?, ?, ?)",
      "subj-sci101", "inst-default", "SCI-101", "General Science", now
    );
  }

  const userCount = (await db.get("SELECT COUNT(*) AS c FROM users")).c;
  if (userCount === 0) {
    const adminPass = process.env.DEFAULT_ADMIN_PASSWORD || "Admin@1234";
    const teacherPass = process.env.DEFAULT_TEACHER_PASSWORD || "Teacher@1234";
    await db.run(
      `INSERT INTO users (id, username, full_name, email, role, institution_id, department_id, organization_id, password_hash, active, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'org-default', ?, 1, ?)`,
      "usr-admin", "admin", "Platform Super Admin", "admin@local", ROLES.SUPER_ADMIN, "inst-default", "dept-sci", hashPassword(adminPass), now
    );

    await db.run(
      `INSERT INTO users (id, username, full_name, email, role, institution_id, department_id, organization_id, password_hash, active, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'org-default', ?, 1, ?)`,
      "usr-teacher", "teacher", "Lead Examiner", "teacher@local", ROLES.TEACHER, "inst-default", "dept-sci", hashPassword(teacherPass), now
    );
  }

  // Ensure default memberships exist for seeded users
  const allSeedUsers = await db.all("SELECT id, role, organization_id FROM users");
  for (const u of allSeedUsers) {
    await db.run(
      "INSERT INTO memberships (id, user_id, organization_id, role, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING",
      `mem-${u.id}`, u.id, u.organization_id || "org-default", u.role, now
    );
  }

  const tplSql = `INSERT INTO omr_templates (id, name, question_count, options_json, calibration_json, layout_json, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`;
  await db.run(tplSql,
    "std-omr-20",
    "Standard 20-Question OMR (A-D)",
    20,
    JSON.stringify(["A", "B", "C", "D"]),
    JSON.stringify({ fill_threshold: 0.45, blank_threshold: 0.22, ambiguous_delta: 0.14, confidence_threshold: 0.58, bubble_radius_scale: 1.0, grid_offset_x: 0, grid_offset_y: 0 }),
    JSON.stringify({}),
    "usr-admin",
    now,
    now
  );
  await db.run(tplSql,
    "std-omr-50",
    "Standard 50-Question OMR (A-D)",
    50,
    JSON.stringify(["A", "B", "C", "D"]),
    JSON.stringify({ fill_threshold: 0.45, blank_threshold: 0.22, ambiguous_delta: 0.14, confidence_threshold: 0.58, bubble_radius_scale: 1.0, grid_offset_x: 0, grid_offset_y: 0 }),
    JSON.stringify({}),
    "usr-admin",
    now,
    now
  );
  await db.run(tplSql,
    "raptor-prelim-200",
    "Raptor Academy 200-Q OMR (1-4)",
    200,
    JSON.stringify(["1", "2", "3", "4"]),
    JSON.stringify({ fill_threshold: 0.45, blank_threshold: 0.22, ambiguous_delta: 0.14, confidence_threshold: 0.58, bubble_radius_scale: 1.0, grid_offset_x: 0, grid_offset_y: 0 }),
    JSON.stringify({}),
    "usr-admin",
    now,
    now
  );
}

async function seedRaptorSampleExam(db) {
  const now = new Date().toISOString();
  const hasRaptor = await db.get("SELECT id FROM examinations WHERE id = 'raptor-prelim-200q'");
  if (!hasRaptor) {
    await db.tx(async (tx) => {
      await tx.run(
        `INSERT INTO examinations (id, name, subject_id, class_id, omr_template_id, pass_threshold, negative_marking, match_mode, exam_date, created_by, created_at, updated_at)
         VALUES ('raptor-prelim-200q', 'Raptor Academy Preliminary Test (200Q)', 'subj-sci101', 'class-10a', 'raptor-prelim-200', 40, 0, 'exact', ?, 'usr-teacher', ?, ?)`,
        now.slice(0, 10), now, now
      );

      const sampleQs = [];
      for (let i = 1; i <= 200; i++) {
        const ans = String(((i - 1) % 4) + 1);
        await tx.run(
          `INSERT INTO questions (id, exam_id, q_num, q_type, expected_answer, points, keywords, rubric_json, partial_credit)
           VALUES (?, 'raptor-prelim-200q', ?, 'mcq', ?, 1, '', '[]', 0)`,
          `raptor-prelim-200q-q${i}`, i, ans
        );
        sampleQs.push({ q: i, type: "mcq", answer: ans, points: 1, keywords: "" });
      }
      await tx.run(
        "INSERT INTO answer_keys (id, exam_id, version, key_json, created_by, created_at) VALUES ('key-raptor-prelim-200q-v1', 'raptor-prelim-200q', 1, ?, 'usr-teacher', ?) ON CONFLICT DO NOTHING",
        JSON.stringify(sampleQs), now
      );
    });
  }
}

async function migrateLegacyJsonIfNeeded(db) {
  const examCount = (await db.get("SELECT COUNT(*) AS c FROM examinations")).c;
  if (examCount > 0 || !fs.existsSync(LEGACY_JSON_FILE)) return;

  let legacy;
  try {
    legacy = JSON.parse(fs.readFileSync(LEGACY_JSON_FILE, "utf8"));
  } catch {
    return;
  }

  const now = new Date().toISOString();
  await db.tx(async (tx) => {
    for (const k of legacy.keys || []) {
      await tx.run(
        `INSERT INTO examinations (id, name, subject_id, class_id, omr_template_id, pass_threshold, negative_marking, match_mode, exam_date, created_by, created_at, updated_at)
         VALUES (?, ?, 'subj-sci101', 'class-10a', 'std-omr-20', ?, ?, 'fuzzy', ?, 'usr-teacher', ?, ?) ON CONFLICT DO NOTHING`,
        k.id,
        k.name || "Migrated Exam",
        Number(k.passThreshold) || 60,
        Number(k.negativeMarking) || 0,
        now.slice(0, 10),
        k.updatedAt || now,
        k.updatedAt || now
      );
      for (const q of k.questions || []) {
        await tx.run(
          `INSERT INTO questions (id, exam_id, q_num, q_type, expected_answer, points, keywords, rubric_json, partial_credit)
           VALUES (?, ?, ?, ?, ?, ?, ?, '[]', 0)
           ON CONFLICT (id) DO UPDATE SET q_type = EXCLUDED.q_type, expected_answer = EXCLUDED.expected_answer, points = EXCLUDED.points, keywords = EXCLUDED.keywords`,
          `${k.id}-q${q.q}`,
          k.id,
          Number(q.q),
          q.type || "mcq",
          String(q.answer || ""),
          Number(q.points) || 1,
          String(q.keywords || "")
        );
      }
      await tx.run(
        `INSERT INTO answer_keys (id, exam_id, version, key_json, created_by, created_at)
         VALUES (?, ?, 1, ?, 'usr-teacher', ?)
         ON CONFLICT (id) DO UPDATE SET key_json = EXCLUDED.key_json`,
        `key-${k.id}-v1`, k.id, JSON.stringify(k.questions || []), k.updatedAt || now
      );
    }

    for (const s of legacy.submissions || []) {
      const examId = s.examId || (legacy.keys?.[0]?.id || "general-science-101");
      await tx.run(
        `INSERT INTO submissions (id, exam_id, student_name, student_roll, earned, total, percentage, grade, passed, uncertainty_count, alignment_method, graded_by, graded_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'legacy_ocr', 'usr-teacher', ?) ON CONFLICT DO NOTHING`,
        s.id,
        examId,
        s.studentName || "Student",
        s.studentId || "-",
        Number(s.earned) || 0,
        Number(s.total) || 0,
        Number(s.percentage) || 0,
        s.grade || "F",
        s.passed ? 1 : 0,
        s.gradedAt || now
      );
      for (const r of s.results || []) {
        await tx.run(
          `INSERT INTO responses (id, submission_id, q_num, detected_answer, classification, confidence) VALUES (?, ?, ?, ?, ?, 100) ON CONFLICT DO NOTHING`,
          `${s.id}-r${r.q}`, s.id, Number(r.q), r.detected ?? null, r.detected ? "ANSWERED" : "BLANK"
        );
        await tx.run(
          `INSERT INTO grading_results (id, submission_id, q_num, q_type, expected_answer, earned, max_points, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
          `${s.id}-g${r.q}`, s.id, Number(r.q), r.type || "mcq", r.answer || r.expected || "", Number(r.earned) || 0, Number(r.points) || 1, r.status || "wrong"
        );
      }
    }
  });
}

async function writeAuditLog(db, { userId = null, username = "system", organizationId = "org-default", action, resource, details = {}, ip = "" }) {
  const id = "aud-" + Date.now() + "-" + Math.random().toString(36).slice(2, 7);
  await db.run(
    `INSERT INTO audit_logs (id, user_id, username, organization_id, action, resource, details_json, ip_address, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, userId, username, organizationId, action, resource, JSON.stringify(details), ip, new Date().toISOString()
  );
}

async function trackUsage(db, organizationId, metric, delta = 1) {
  const now = new Date().toISOString();
  const ym = now.slice(0, 7);
  const id = "usg-" + Date.now() + "-" + Math.random().toString(36).slice(2, 6);
  await db.run(
    "INSERT INTO usage_records (id, organization_id, metric, delta, period_ym, recorded_at) VALUES (?, ?, ?, ?, ?, ?)",
    id, organizationId || "org-default", metric, delta, ym, now
  );
}

async function getOrgSubscriptionStatus(db, organizationId) {
  const org = await db.get(
    `SELECT o.*, p.name AS plan_name, p.max_exams, p.max_sheets_per_month, p.max_users, p.price_monthly
     FROM organizations o
     JOIN subscription_plans p ON p.id = o.plan_id
     WHERE o.id = ?`,
    organizationId || "org-default"
  );
  if (!org) return null;
  const ym = new Date().toISOString().slice(0, 7);
  const sheetsMonth = (
    await db.get(
      "SELECT COALESCE(SUM(delta), 0) AS c FROM usage_records WHERE organization_id = ? AND metric = 'sheets_processed' AND period_ym = ?",
      org.id, ym
    )
  ).c;
  const examsCount = (await db.get("SELECT COUNT(*) AS c FROM examinations WHERE organization_id = ?", org.id)).c;
  const usersCount = (await db.get("SELECT COUNT(*) AS c FROM memberships WHERE organization_id = ?", org.id)).c;
  return {
    organization: { id: org.id, name: org.name, slug: org.slug, planId: org.plan_id, planName: org.plan_name, priceMonthly: org.price_monthly },
    limits: { maxExams: org.max_exams, maxSheetsPerMonth: org.max_sheets_per_month, maxUsers: org.max_users },
    usage: { examsCount, sheetsThisMonth: sheetsMonth, usersCount, period: ym },
  };
}

async function createDatabaseBackup() {
  const db = getDb();
  if (db.isPostgres) {
    return { mode: "postgres", filename: null, message: "Managed PostgreSQL backups are handled by Supabase." };
  }
  if (!fs.existsSync(BACKUP_DIR)) fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const dest = path.join(BACKUP_DIR, `exam_grader_${stamp}.db`);
  await db.exec("PRAGMA wal_checkpoint(FULL);");
  fs.copyFileSync(db.__dbPath, dest);
  return { mode: "sqlite", filename: path.basename(dest), path: dest, sizeBytes: fs.statSync(dest).size };
}

module.exports = {
  initDb,
  getDb,
  isPostgres,
  writeAuditLog,
  trackUsage,
  getOrgSubscriptionStatus,
  createDatabaseBackup,
  DATA_DIR,
  UPLOADS_DIR,
  BACKUP_DIR,
};
