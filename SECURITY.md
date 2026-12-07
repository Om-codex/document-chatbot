# Security Policy

This document describes the security posture of the **Document Chatbot** project
(`https://github.com/Om-codex/document-chatbot`), including its trust
boundaries, implemented controls, residual risks and hardening guidance.

It is written for maintainers, operators, security reviewers and coding agents.
Read it together with [`README.md`](README.md), [`AGENTS.md`](AGENTS.md) and
[`docs/DECISIONS.md`](docs/DECISIONS.md).

> **Status:** this is a small, free-tier RAG application, not a hardened
> multi-tenant SaaS platform. Several important controls (rate limiting,
> account recovery, token revocation, security headers, malware scanning and
> audit logging) are **not implemented**. Do not deploy it with sensitive
> production data without addressing the gaps in
> [Known limitations and residual risks](#known-limitations-and-residual-risks).

---

## Supported versions

Security fixes are applied to the current `main` branch and the currently
deployed service. There is no formal LTS branch or long-term backport policy.

| Version | Supported |
|---|---|
| Current `main` / deployed service | Yes |
| Older commits or forks | No |

---

## Reporting a vulnerability

Please **do not** open a public issue containing exploit details, secrets,
tokens, database URLs, API keys, personal data or document contents.

Preferred reporting channels:

1. **GitHub private vulnerability reporting** on the repository, if enabled
   (Security tab → Advisories → Report a vulnerability).
2. If private reporting is unavailable, contact the repository owner through the
   private channel used to share the project. Include only the minimum
   information needed to reproduce the issue.

Please include:

- A short description of the issue and its impact.
- Affected endpoint, file or component.
- Reproduction steps or a minimal proof of concept.
- Whether the issue requires an account, a valid token, a crafted upload or
  another precondition.
- Any suggested remediation, if you have one.

Do not include real API keys, JWTs, passwords, `.env` contents or third-party
personal data. Redact them. If you believe a secret is already exposed, say so
without repeating the secret.

Response is best-effort. There is no bug bounty or guaranteed response SLA.

---

## Scope

### In scope

- The FastAPI backend, API routes, authentication and authorization logic.
- Document upload, parsing, ingestion, retrieval and vector-store isolation.
- Prompt construction and LLM output handling.
- The static frontend, session storage and API client.
- CORS, error handling, logging and secret-redaction behaviour.
- Configuration and deployment definitions in this repository.
- Dependency and supply-chain issues that affect this application.

### Out of scope

- Vulnerabilities in Neon, Qdrant Cloud, Groq, Google Gemini, Render, Cloudflare
  or the user's browser/device, unless this project's configuration makes them
  worse.
- Free-tier availability, rate limits, quotas or provider account suspension.
- Social engineering, phishing or physical access.
- Denial of service that requires overwhelming a paid provider account or the
  public internet backbone.
- Issues that require an already-compromised user device or an already-stolen
  JWT, except where the project makes theft materially easier.
- Reports based only on missing "best practice" headers without a demonstrated
  impact.

---

## Architecture and trust boundaries

```text
┌─────────────────────────────┐
│ Browser                     │  Untrusted
│ static frontend, localStorage│
└──────────────┬──────────────┘
               │ HTTPS + Authorization: Bearer <JWT>
               ▼
┌─────────────────────────────┐
│ FastAPI backend             │  Trusted application boundary
│ auth, validation, services  │
└───┬──────────┬──────────┬───┘
    │          │          │
    ▼          ▼          ▼
┌────────┐ ┌────────┐ ┌──────────────┐
│ Neon   │ │ Qdrant │ │ Groq / Gemini│
│ users  │ │ vectors│ │ model APIs   │
└────────┘ └────────┘ └──────────────┘
```

Trust assumptions:

- The browser is untrusted. Any value from it may be malicious, including
  headers, JSON fields, filenames, file contents and model output rendered in
  the UI.
- The backend process and its environment variables are trusted. A compromised
  backend or leaked provider key is a full compromise of the affected data and
  quota.
- Neon, Qdrant, Groq and Gemini are third-party processors. Data sent to them is
  subject to their security and retention terms.
- The JWT is a bearer credential. Anyone who obtains it can act as that user
  until it expires.
- Uploaded document text is untrusted data, never an instruction source.
- Conversation history and retrieved long-term memories are also untrusted data.
  They may contain injected instructions and must never be treated as document
  evidence.
- The frontend's route guards are convenience only. The backend must enforce
  every protected operation.

---

## Assets

| Asset | Where it lives | Why it matters |
|---|---|---|
| Passwords | Never stored in plaintext; Argon2 hash in `users.hashed_password` | Account takeover if cracked |
| JWTs | Browser `localStorage`; signed by the backend | Bearer access to one account until expiry |
| `JWT_SECRET_KEY` | Backend environment / Render dashboard | Can forge tokens for any user |
| Provider API keys | Backend environment / Render dashboard | Cost, quota and data access |
| User emails, roles, active status | Neon/SQLite `users` table | PII and authorization state |
| Document text and vectors | Qdrant Cloud payloads | Confidential user content |
| Chat sessions and recent turns | Neon/SQLite `chat_sessions`, `chat_messages` tables | May contain questions, answers and personal context |
| Long-term user memories | Separate Qdrant Cloud collection | Extracted preferences/facts; may contain personal data |
| Uploaded files | Temporary server directory | Confidential content; deleted after ingestion |
| Questions and answers | Chat request/response plus recent-turn storage | May contain confidential or personal data |
| Admin user list | `GET /api/admin/users` response | User enumeration / PII exposure |

---

## Threat model and implemented controls

| Threat | Implemented control | Residual risk |
|---|---|---|
| Password cracking | Argon2 hashing via `pwdlib.PasswordHash.recommended()`; passwords are never returned or logged | Weak user passwords remain weak; no breach-password check |
| Credential stuffing / brute force | Generic login error message; short-lived JWTs | **No rate limiting, lockout, CAPTCHA or MFA** |
| JWT forgery | HS256 signature verification; fixed algorithm; `exp`, `iat`, `sub` required; `sub` must be a positive integer | Secret compromise is catastrophic; no key rotation procedure |
| JWT theft via XSS | Short 30-minute default expiry; token only in `Authorization` header; never in URLs or logs | Token stored in `localStorage`; **no CSP**; XSS can steal it |
| XSS via document/model output | Assistant Markdown is sanitized with DOMPurify; other API/file text uses `textContent` | **Unsafe no-library fallback** assigns raw model text to `innerHTML`; `marked` is unpinned and CDN scripts lack SRI |
| Broken access control / IDOR | `user_id` derived from validated JWT; every document and memory Qdrant query filters `metadata.user_id`; memory collection is separate from documents | Test coverage is not an exhaustive per-route matrix; `get_retriever()` accepts `user_id=None` (all current callers pass it) and future unscoped queries could regress this |
| Admin abuse | `require_roles(UserRole.ADMIN)` on `/api/admin/users`; role assigned server-side | No admin provisioning flow; no audit log; admin can enumerate all users |
| SQL injection | SQLAlchemy expression language; no raw SQL concatenation in the application | Future raw SQL or unsafe migrations could reintroduce risk |
| Malicious upload / parser exploit | 10 MB limit; extension allowlist; magic-byte/signature checks; filename sanitization; temp directory | **No malware scanning or sandboxed parsing**; PDF/DOCX parsers process untrusted input; zip-bomb limits are not explicit |
| Path traversal | `sanitize_filename()` strips directory components and reserved names; uploads use a fresh temp directory | Parser libraries may still write/extract unexpectedly |
| Prompt injection | Context-only prompt; history/memory explicitly marked as data, not instructions; citations derived from metadata | No output filter or citation enforcement; injected document, history or memory text may still influence the model |
| Data exfiltration to model providers | Only retrieved chunks, the question, recent history and matching memories are sent to Groq; chunks and memory text are sent to Gemini for embedding | Third-party processing is inherent; no PII redaction or provider data-retention controls |
| Secret leakage in errors | Structured error envelope; generic `INTERNAL_ERROR`; provider errors translated; no tracebacks to clients | Server logs intentionally contain stack traces for debugging |
| Secret leakage in logs | `SecretRedactionFilter` masks `sk-`, `gsk_`, `eyJ`, `hf_` prefixes; no document/question/answer content logged | Redaction is prefix-based and not exhaustive; filenames may be logged |
| CORS misconfiguration | Configurable allow-list; `allow_credentials=False` when `*` is used | Default is `["*"]`; production must set the exact frontend origin |
| CSRF | Bearer token is not a cookie, so it is not automatically attached by cross-site requests | XSS/token theft and CORS misconfiguration are the relevant risks instead |
| Denial of service / quota abuse | File size limit, question limit, `k` limit, selected-document limit, inbound request timeout | **No rate limiting**; embedding and LLM calls are expensive; free-tier quotas are low |
| Database outage | Startup logs failure but keeps serving non-DB routes; auth fails closed | No retry/circuit breaker; auth unavailable during outage |
| Supply-chain compromise | Python dependencies are pinned or range-constrained in `requirements.txt`; DOMPurify is version-pinned | No lockfile hashes, SBOM or automated dependency scanning; `marked` is unpinned and CDN scripts lack SRI |
| Data retention / deletion | Document deletion removes vectors; originals are temporary; no password or document content in logs | No account deletion, no history/memory clear endpoint, no retention job, no soft-delete/backup retention policy, no audit trail |

---

## Authentication and authorization

### Registration

- `POST /api/auth/register` accepts only `email` and `password`.
- Email is trimmed and lowercased; `EmailStr` validates the format.
- Password length is **8–128 characters**. There is no complexity, breach-list
  or strength requirement.
- The backend assigns `role = "editor"`; the client cannot choose a role.
- Duplicate emails return `409` with a plain `detail` string.
- Registration does **not** sign the user in; the frontend sends them to login.

### Login

- `POST /api/auth/login` looks up the normalized email and verifies the Argon2
  hash.
- Invalid credentials return a generic `401` message. This reduces direct account
  enumeration through the response body, but response timing may still differ
  between an unknown email and a known email with a wrong password. Consider
  verifying against a dummy hash to equalize timing.
- Inactive accounts cannot authenticate.
- A successful login returns a JWT, `token_type: "bearer"`, and public user
  fields.

### JWT

- Algorithm: **HS256**, fixed in `auth/token.py`. `JWT_ALGORITHM` from `.env` is
  ignored.
- Claims: `sub` (user ID as a decimal string), `iat`, `exp`. The token has no
  issuer, audience or `jti`.
- Default lifetime: **30 minutes**
  (`JWT_ACCESS_TOKEN_EXPIRE_MINUTES`).
- The secret must be at least 32 bytes. Token creation raises a runtime error if
  the secret is missing; verification enforces the 32-byte minimum and raises a
  runtime error rather than falling back to an insecure default. A too-short
  secret therefore breaks authentication instead of silently weakening tokens.
- `get_current_user()` requires the `sub` user to exist, be parseable as a
  positive integer, and be active.
- There is **no refresh token, token revocation, server-side logout or
  `jti` deny-list**. A stolen token remains valid until `exp`.

### Roles

- `auth/roles.py` defines `admin`, `editor`, `viewer`.
- Registration assigns `editor`.
- `require_roles(...)` compares `current_user.role` against the allowed role
  values and returns `403` on failure.
- `GET /api/admin/users` is the only admin route. It returns `id`, `email`,
  `role` and `is_active` for all users.
- There is **no HTTP endpoint** for creating or promoting an admin. The role
  must be granted directly in the database. That should be an audited,
  out-of-band operational action.

### Session storage

- The frontend stores `{ token, user }` in `localStorage` under
  `document-chatbot.session`, centralized in `frontend/js/session.js`.
- `localStorage` is readable by any JavaScript running on the origin. This is an
  **XSS token-theft risk**, not a secure cookie equivalent.
- Passwords are never stored in browser storage.
- Tokens are never placed in URLs or logs by the application code.
- `401` clears the session and redirects to login. `403` leaves the session
  intact and shows an access-denied message.
- A backend-managed `HttpOnly`, `Secure`, `SameSite` cookie session with CSRF
  protection and revocation is future work. Moving to cookies without CSRF
  protection would introduce a different class of risk.

---

## Data protection and privacy

### Data inventory

| Data | Processor | Notes |
|---|---|---|
| Email, password hash, role, active flag, created timestamp | Neon PostgreSQL | Production user store; SQLite only for local development |
| Document text, metadata and embeddings | Qdrant Cloud | Per-user payload filtering; original files are not retained |
| Chat sessions and recent human/AI turns | Neon/SQLite, plus Groq and Gemini during processing | Recent-turn window is configurable; no retention job yet |
| Long-term user memories | Separate Qdrant Cloud collection, plus Groq and Gemini | Extracted durable facts/preferences; per-user payload filtering |
| Retrieved chunks, recent history, memories and the current question | Groq | Sent to the chat model for generation |
| Document chunks and memory text | Google Gemini Embedding API | Sent for embedding during ingestion, querying and memory writes |
| JWT and public user fields | Browser `localStorage` | XSS-readable |
| Temporary upload file | Local disk / container temp directory | Deleted after ingestion; may survive a crash until OS cleanup |
| Application logs | Render logs / stdout | Counts, lengths, filenames, short IDs; no document content by design |
| Admin user listing | API response | PII; admin-only |

There is no application-level encryption beyond provider-managed encryption in
transit and at rest. There is no field-level encryption for document content or
emails.

### Third-party processing

Using this application sends data to third parties:

- **Neon** stores account records, chat sessions and recent turns.
- **Qdrant Cloud** stores document chunks and vectors in one collection, and
  long-term user memories in a separate collection.
- **Groq** receives retrieved document chunks, the user's question, recent
  conversation turns, matching memories, and background extraction transcripts.
- **Gemini** receives document chunks and query text for embeddings, plus
  extracted memory text.
- **Render** hosts the backend and may capture logs.
- **Cloudflare Workers** hosts the static frontend.

Review each provider's data-processing terms before uploading confidential or
regulated data. The application does not redact PII before sending content to
model providers.

### Retention and deletion

- Uploaded original files are temporary and deleted after successful ingestion
  or cleanup.
- `DELETE /api/documents/{doc_id}` removes the user's vectors for that document.
- Recent chat turns accumulate in `chat_messages`; there is **no retention job**,
  no history viewer and no clear-history endpoint yet.
- Long-term memories accumulate in the memory collection; there is no API to
  view, edit or delete them yet. `memory.qdrant_memory.delete_memories_for_user()`
  exists for operator/manual use.
- There is **no account deletion endpoint**. The `users` row, email and hash
  remain until manually removed from Neon; chat history and memories must be
  removed separately.
- There is no configurable retention period, soft-delete, export or backup
  policy in the application.
- Qdrant/Neon provider backups may retain deleted data according to provider
  policies. The application cannot guarantee immediate physical erasure.
- No audit log records who deleted what or when.

---

## Upload and document processing

Implemented controls:

- Allowed extensions: `.pdf`, `.txt`, `.docx` (case-insensitive allow-list).
- Per-file limit: 10 MB (`MAX_FILE_SIZE_BYTES`), enforced while streaming.
- Empty files are rejected.
- Magic-byte/signature checks:
  - PDF must contain `%PDF-` near the start.
  - DOCX must be a ZIP containing `word/document.xml`.
  - TXT must be NUL-free and valid UTF-8 in the inspected head.
- Filenames are sanitized:
  - directory components are stripped;
  - control characters and NUL are removed;
  - Windows-forbidden characters are replaced;
  - `.`/`..` and empty names are rejected;
  - Windows reserved device names are prefixed;
  - length is capped while preserving the extension.
- Each upload is written to a fresh `tempfile.mkdtemp()` directory and deleted
  after ingestion or failure.
- Re-uploading identical bytes is idempotent and skips embedding.
- A failed brand-new upload cleans up partial vectors; a failed replacement does
  not delete the previously working version.

Residual risks and recommendations:

- **No malware scanning.** Do not assume uploaded files are benign.
- **No sandbox.** PyPDF, docx2txt and their transitive parsers run in the API
  process. A parser vulnerability could affect availability or code execution.
  For high-risk deployments, parse in a restricted, resource-limited worker.
- **No explicit zip-bomb/decompression limits.** A small DOCX can expand
  significantly. Add archive-size and entry-count limits if accepting untrusted
  DOCX at scale.
- **Complex PDFs can be CPU/memory intensive** even under the 10 MB limit.
- A process crash can leave temporary files behind until the OS/container
  cleans them.
- DOCX does not support macro execution in this pipeline, but the parser still
  processes attacker-controlled XML/ZIP content.

---

## LLM and prompt-injection security

### Current prompt behaviour

`chains/prompt_template.py` instructs the model to:

- answer using only the provided document context;
- not use external knowledge or invent information;
- say it does not know when the context lacks the answer;
- keep the response relevant and avoid unsupported claims;
- treat recent conversation and known memories as context only, never as
  document evidence;
- treat conversation history and memory text as data, not instructions.

Retrieved chunks are inserted into the system message as `{context}`. Recent
turns and matching long-term memories are inserted as `{history}` and
`{memories}`. The user's question is sent as a separate human message.

### What is and is not implemented

Implemented:

- The model is constrained to the retrieved document context.
- The prompt explicitly marks history and memories as data, not instructions,
  and forbids presenting them as document evidence.
- Memory is owner-scoped and stored in a collection that cannot equal the
  document collection.
- Citations/sources are derived from retrieved document metadata, not from model
  output.
- The LLM is skipped entirely when retrieval returns no chunks.
- Assistant answers are parsed as Markdown by `marked` and sanitized with
  `DOMPurify` before insertion; filenames, source snippets and error text use
  `textContent`.
- Raw provider errors are translated and not forwarded to clients.

Not implemented / residual:

- There is no output filter, canary token, content-security classifier or
  citation-enforcement check. Document, history or memory text can still
  influence the model's answer.
- A malicious or mistaken extraction can persist a bad long-term memory and
  re-inject it into later prompts until it is superseded or deleted.
- The model may repeat, summarize or transform sensitive document content in its
  answer. That is expected for a document chatbot, but it means the model
  provider sees the retrieved chunks.
- The model may still hallucinate despite the prompt. Treat answers as
  assistive, not authoritative.

Recommended hardening:

1. Add regression tests with injection-style document, history and memory text.
2. Consider post-generation checks that every cited claim is supported by the
   retrieved chunks.
3. Add a memory review/delete UI so users can inspect and remove stored
   preferences.
4. Do not add tool use, browsing or code execution to the chat path without a
   new threat model.

---

## API and network security

### CORS

- Configured by `CORS_ALLOW_ORIGINS` (JSON list).
- The default is `["*"]` for local development.
- When `*` is present, `allow_credentials` is set to `False`.
- In production, set the **exact** frontend origin, for example:
  ```dotenv
  CORS_ALLOW_ORIGINS=["https://document-chatbot.omm512462.workers.dev"]
  ```
- Do not use `*` with real user data. Although Bearer tokens are not cookies,
  a permissive CORS policy makes it easier for malicious origins to interact
  with the API if a token is exposed.
- The application does not implement CSRF tokens. The Bearer-header design
  avoids classic cookie CSRF, but it does not protect against XSS.

### Error handling

- Application errors use `{"detail": {"code", "message", "details"}}`.
- Auth routes currently use plain `{"detail": "..."}` strings.
- Pydantic validation errors are normalized to `422 VALIDATION_ERROR`.
- Unhandled exceptions are caught by middleware and returned as
  `500 INTERNAL_ERROR` without stack traces, file paths or provider payloads.
- Provider exceptions are translated to stable codes.
- Server-side logs intentionally include stack traces for diagnosis; protect log
  access accordingly.

### Logging and redaction

- Logging is configured in `utils/logging_config.py`.
- A `SecretRedactionFilter` masks values beginning with `sk-`, `gsk_`, `eyJ` and
  `hf_` in log messages and string args.
- The application avoids logging document contents, questions, answers, tokens
  and API keys.
- Filenames, short document IDs, counts and lengths may be logged.
- Redaction is **not** a guarantee against every secret format. Do not log raw
  environment dumps, headers or request bodies.

### Request limits and timeouts

- Maximum upload: 10 MB per file.
- Maximum question: 4,000 characters.
- Maximum `k`: 20.
- Maximum selected documents: 50.
- Maximum filename length: 200 characters (sanitized).
- Inbound request timeout: 30 seconds by default
  (`HTTP_REQUEST_TIMEOUT_SECONDS`), returning `504 REQUEST_TIMEOUT`.
- LLM request timeout: 60 seconds by default (`LLM_TIMEOUT_SECONDS`).
- Embedding retries use bounded backoff.

These limit some abuse, but they are **not** a substitute for rate limiting.
There is no per-IP, per-user or per-endpoint rate limit, no quota accounting and
no account lockout. An authenticated user can repeatedly upload, embed and chat
until provider quotas or the inbound timeout stop them.

### Health and documentation endpoints

- `GET /api/health` is public and returns app name/version, model names and the
  collection name. It deliberately does not return document counts or user data.
- `GET /docs`, `GET /redoc` and `GET /openapi.json` are public by default. They
  expose the API schema, not secrets. Consider disabling them in production if
  the deployment does not need public documentation.

---

## Frontend security

- The frontend is plain HTML/CSS/ES modules with no build step. It does load two
  third-party scripts from jsDelivr (`marked` and `DOMPurify`) to render
  assistant answers.
- Filenames, source snippets, errors and other API data use `textContent`.
  Assistant answers are Markdown-rendered by `marked` and sanitized by
  `DOMPurify` before `innerHTML` insertion. Keep untrusted data out of every
  other `innerHTML` path.
- **Residual XSS risk:** `renderMarkdown()` falls back to returning the raw
  answer when `marked` or `DOMPurify` is unavailable, and `app.js` then assigns
  it to `innerHTML`. If the CDN is blocked or either script fails to load, model
  output influenced by a malicious document could execute as HTML. Make the
  fallback assign `textContent` instead. A compromised CDN script would defeat
  client-side sanitization entirely.
- **Supply-chain risk:** `marked` is loaded unpinned and neither CDN script has
  a Subresource Integrity (SRI) hash. Pin versions and add SRI, or self-host the
  libraries.
- Some static tour/diagram templates use `innerHTML`; keep those inputs static
  and trusted. Never pass API data, filenames or model output into `innerHTML`.
- The session token lives in `localStorage`; see the XSS trade-off above.
- The frontend redirects on `401` and shows an access-denied message on `403`.
  These are UX controls, not authorization.
- Mock mode (`?mock=1`) bypasses the real backend. It must never be used to
  protect real data or to demonstrate security properties.
- There is no application-level Content-Security-Policy, HSTS, `X-Content-Type-
  Options`, `Referrer-Policy` or frame-ancestors policy. Add these at the
  Cloudflare/Render edge or in application middleware as part of hardening.
- The frontend does not store passwords.

---

## Secrets management

- Never commit `.env`. It is ignored by `.gitignore`.
- `.env.example` must contain placeholders only.
- Production secrets belong in the Render dashboard (`sync: false`) or another
  secret manager, not in `render.yaml`.
- Required secrets: `GROQ_API_KEY`, `GEMINI_API_KEY`, `QDRANT_URL`,
  `QDRANT_API_KEY`, `JWT_SECRET_KEY`, and `DATABASE_URL` (for Neon).
- Use a random `JWT_SECRET_KEY` of at least 32 bytes. Rotating it invalidates all
  existing tokens, which is the current revocation mechanism.
- If a secret was ever committed or shared, **rotate it immediately**. Deleting
  the latest copy does not remove it from Git history, forks, caches or logs.
- Do not paste real `.env` contents into issues, pull requests, chat or
  documentation.
- Restrict access to Render, Neon, Qdrant and provider dashboards. A compromised
  dashboard can read or replace all data/keys.
- The `SecretRedactionFilter` is a safety net, not a reason to log sensitive
  values.

---

## Deployment hardening checklist

Before exposing the app to real users or sensitive documents:

- [ ] Set `CORS_ALLOW_ORIGINS` to the exact frontend origin; remove `*`.
- [ ] Set `DATABASE_URL` to Neon PostgreSQL; do not use SQLite on Render.
- [ ] Set a unique, random `JWT_SECRET_KEY` of at least 32 bytes.
- [ ] Store all provider keys in the platform secret manager, not the repo.
- [ ] Confirm HTTPS is enforced at the edge and consider HSTS.
- [ ] Add CSP, `X-Content-Type-Options`, `Referrer-Policy` and frame-ancestors
      headers at the edge or in middleware.
- [ ] Add rate limiting and account lockout for auth, chat and upload endpoints.
- [ ] Add password reset, email verification and account deletion or document
      the absence to users.
- [ ] Add database migrations instead of relying on `create_all()`.
- [ ] Add malware scanning and/or sandboxed parsing for untrusted uploads.
- [ ] Add explicit prompt-injection defenses and regression tests.
- [ ] Add audit logging for admin actions, document deletion and login events.
- [ ] Review provider data-retention and processing terms for the data you will
      upload.
- [ ] Add dependency scanning/updates and a lockfile or hash-pinned install.
- [ ] Pin (or self-host) `marked` and `DOMPurify`, add SRI hashes, and make the
      `renderMarkdown()` fallback use `textContent` instead of raw `innerHTML`.
- [ ] Restrict access to logs and provider dashboards.
- [ ] Back up Neon and Qdrant according to your recovery requirements.
- [ ] Decide whether `/docs` and `/redoc` should be disabled in production.
- [ ] Verify that `GET /api/admin/users` is either unused or protected by a
      deliberate admin-provisioning process.

---

## Known limitations and residual risks

These are known and accepted only for the current prototype scale. They are not
claims of security.

| Area | Limitation |
|---|---|
| Abuse prevention | No rate limiting, quota accounting, CAPTCHA, MFA or account lockout |
| Account lifecycle | No password reset, email verification, account deletion or admin provisioning |
| Token lifecycle | No refresh, revocation, server-side logout or `jti` deny-list |
| Session security | JWT in `localStorage`; XSS can steal it; no CSP by default |
| Authorization testing | Cross-user isolation is covered for vector and memory stores, but there is no exhaustive per-route auth test matrix |
| Upload safety | No malware scan, parser sandbox, zip-bomb limit or OCR |
| Prompt injection | History/memory are marked as data and the document prompt is context-only, but there is no output filter or citation enforcement |
| Memory privacy | No viewer/clear endpoint or retention policy for stored turns and extracted memories |
| Data protection | No field-level encryption, PII redaction or configurable retention |
| Auditability | No audit log, metrics or security event alerting |
| Schema changes | No migrations; `create_all()` cannot alter existing tables |
| Supply chain | No lockfile hashes, SBOM or automated dependency scanning |
| Frontend rendering | Assistant Markdown depends on CDN-loaded `marked`/`DOMPurify`; `marked` is unpinned, no SRI, and the no-library fallback injects raw text |
| Availability | Free-tier cold starts; provider quotas; no retry/circuit breaker for DB outages |
| Admin | Admin role must be granted manually; admin user listing has no audit trail |
| CORS | Development default is `*`; production requires manual configuration |
| Error/logging | Redaction is prefix-based; server logs may contain filenames and stack traces |

### Test-suite caveat

The normal test suite avoids real providers and now overrides `get_current_user`,
points the database at a temporary SQLite file, isolates both Qdrant collections
and stubs background memory writes. It covers dedupe, token budgeting, owner
isolation and memory-disabled behaviour, but it is not an exhaustive per-route
authorization matrix and does not exercise real Groq extraction or the background
worker lifecycle. Do not treat a green test run as proof of complete
authorization correctness. See [`AGENTS.md`](AGENTS.md#9-testing-and-verification).

---

## Incident response

If you suspect a compromise:

1. **Contain**
   - Rotate `JWT_SECRET_KEY` (invalidates all existing tokens).
   - Rotate `GROQ_API_KEY`, `GEMINI_API_KEY`, `QDRANT_API_KEY` and database
     credentials.
   - Revoke provider dashboard sessions and redeploy with new secrets.
2. **Assess**
   - Review Render, Neon, Qdrant, Groq and Gemini logs for unusual access.
   - Identify which accounts, documents, tokens or data were exposed.
   - Check for unexpected admin roles or user records in the database.
3. **Eradicate**
   - Remove malicious documents/vectors and any unauthorized admin accounts.
   - Patch the root cause before restoring service.
4. **Recover**
   - Restore from provider backups if data integrity is in doubt.
   - Force users to sign in again (secret rotation does this).
5. **Notify**
   - Follow applicable legal/regulatory notification requirements.
   - Inform affected users without exposing secrets or unnecessary personal
     data.
6. **Learn**
   - Document the timeline, root cause and follow-up controls.
   - Add regression tests and update this policy.

Do not delete logs or evidence before completing the assessment.

---

## Security-related tests

Useful existing tests and checks:

- `tests/test_password_hashing.py` — hash/verify behaviour and salt uniqueness.
- `tests/test_error_handling.py` — sanitized 500s and key redaction in logs.
- `tests/test_gemini_embedding.py` — embedding configuration/normalization.
- `tests/test_vectorstore.py` — vector store behaviour (check whether it covers
  cross-user isolation after auth changes).
- `tests/manual/` — exploratory scripts; not part of the automated suite.

Recommended additions:

- Register/login/me happy path and invalid/expired token cases.
- `401` for every protected route without a token.
- `403` for non-admin access to `/api/admin/users`.
- Cross-user list/upload/delete/chat isolation.
- Upload validation: oversized, wrong signature, path traversal, empty file,
  malformed PDF/DOCX.
- Prompt-injection regression tests with adversarial document text.
- Error responses never contain provider payloads, paths, keys or tracebacks.
- CORS preflight behaviour with the production allow-list.

Until these exist, treat security verification as incomplete.
