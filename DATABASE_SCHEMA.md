# Database Schema — SQLite WAL (`data/exam_grader.db`)

Managed via `src/db.js` with `schema_migrations` (v1 + v2), `PRAGMA foreign_keys = ON`, and `PRAGMA journal_mode = WAL`.

## Core & Multi-Tenant SaaS Tables
- `organizations (id PK, name, slug UNIQUE, plan_id FK -> subscription_plans, settings_json, active, created_at)`
- `subscription_plans (id PK, name, max_exams, max_sheets_per_month, max_users, price_monthly)`
- `memberships (id PK, user_id FK -> users, organization_id FK -> organizations, role FK -> roles, created_at, UNIQUE(user_id, organization_id))`
- `users`, `roles`, `students`, `subjects`, `omr_templates` (tenant-scoped via `organization_id`)
- `examinations (id PK, organization_id FK, name, status, pass_threshold, negative_marking, unanswered_marks, auto_finalize_uncertain, match_mode, omr_template_id, ...)`
- `questions (id PK, exam_id FK -> examinations CASCADE, q_num, q_type, section, expected_answer, points, keywords, rubric_json, partial_credit)`
- `answer_keys (id PK, exam_id FK -> examinations CASCADE, version, key_json, created_by, created_at)`
- `upload_batches (id PK, organization_id FK, exam_id FK, template_id, status, total_sheets, processed_sheets, failed_sheets, created_by, created_at, completed_at)`
- `uploaded_sheets (id PK, batch_id FK -> upload_batches CASCADE, organization_id FK, exam_id FK, submission_id FK, original_filename, stored_path, annotated_path, image_hash, page_number, status, error_message, created_at, processed_at)`
- `submissions (id PK, organization_id FK, exam_id FK, student_id FK, student_name, student_roll, set_code, earned, total, percentage, grade, passed, uncertainty_count, review_status, original_path, annotated_path, correct_count, incorrect_count, blank_count, section_scores_json, image_hash, ...)`
- `responses`, `grading_results`, `manual_overrides`, `review_records`, `usage_records`, `audit_logs`, `app_settings`
