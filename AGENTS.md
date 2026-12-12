# AGENTS.md — working guide for coding agents

This file is the operating manual for AI coding agents and human contributors
working in `document-chatbot`. Read it before changing code. Read
[`README.md`](README.md), [`docs/API_CONTRACT.md`](docs/API_CONTRACT.md),
[`docs/DECISIONS.md`](docs/DECISIONS.md) and [`SECURITY.md`](SECURITY.md) for the
user-facing, contract, decision and security context.

If a request conflicts with this guide, ask before silently changing
security-sensitive behaviour. Prefer the smallest change that preserves the
existing architecture.

---

## 1. What this project is

A FastAPI RAG service plus a framework-free static frontend:

- Users register and log in with email/password.
- The backend issues a JWT Bearer token.
- Signed-in users upload PDF, TXT or DOCX files.
- The ingestion pipeline extracts text, splits it into overlapping chunks,
  embeds the chunks with Google Gemini, and stores vectors + metadata in Qdrant
  Cloud.
- A chat request retrieves the authenticated user's top-k chunks and asks Groq
  to answer using only those chunks.
- The response includes the answer and the source chunks; the frontend renders
  citations.
- All document and chat operations are owner-scoped.

The deployed backend is on Render and the static frontend is on Cloudflare
Workers. Local development serves the frontend from the same FastAPI process
under `/app`.

### Current scope

- Hybrid memory. Recent turns are stored server-side per user in `chat_sessions`
  and `chat_messages`; durable preferences/facts are extracted by Groq and stored
  in a **separate** Qdrant collection (`user_memory_gemini`). Both layers are
  best-effort and fail-open. There is no memory viewer or clear endpoint yet.
- One persistent user account model. No teams, sharing, invitations or
  multi-tenancy beyond per-user isolation.
- Documents live in Qdrant as vectors plus chunk text and metadata. Original
  uploads are temporary and are deleted after ingestion.
- Authentication is JWT Bearer, not cookie sessions. There is no logout endpoint,
  refresh token, password reset or email verification.
- Admin users can list public user records through `GET /api/admin/users`; there
  is no admin UI or admin provisioning endpoint.

### Non-goals for now

Do not add these unless the user explicitly asks and the security/contract
implications are reviewed:

- Memory viewer/clear endpoints, memory editing, or cross-user/shared memory.
- Multi-user document sharing.
- A frontend framework, bundler or build step.
- Local embedding models or PyTorch/sentence-transformers dependencies.
- A job queue, Celery, Redis or multi-worker background processing.
- OAuth/social login.
- Billing or usage metering.

---

## 2. Non-negotiable invariants

1. **Never commit secrets.** `.env` is ignored. Do not print API keys, JWT
   secrets, database URLs with passwords, or full request headers in docs,
   tests, logs or issues. Use placeholders in examples.
2. **Identity comes from the JWT, never from the request body.** Protected
   routes use `current_user.id`. `ChatRequest` still has a legacy `user_id`
   field; it must remain ignored by the route. Do not start trusting it.
3. **Every Qdrant read/write/delete is owner-scoped.** Filters must include
   `metadata.user_id` for list/count/delete/search. Document-specific operations
   also include `metadata.doc_id`. Do not add an unscoped query "just for
   admin/debug".
4. **Documents are the only evidence for document answers.** Keep retrieval and
   `retrieved_chunks` strictly document-based. Do not silently turn unrelated
   model output or future memory into a document source.
5. **Memory is separate, optional and fail-open.** Long-term memories live in
   `MEMORY_COLLECTION_NAME`, which must never equal `QDRANT_COLLECTION_NAME`.
   Every memory scroll/search/upsert/delete filters `metadata.user_id` using the
   authenticated user. A memory failure must never fail a chat response.
6. **Uploaded text and model output are untrusted.** Keep the prompt
   context-only and derive citations from metadata rather than model text.
   Most API/file text is rendered with `textContent`; assistant answers are the
   one exception and go through `renderMarkdown()` (`marked` + `DOMPurify`) in
   `frontend/js/app.js`. Never add a raw `innerHTML` path for untrusted data, and
   keep the sanitizer fallback fail-closed rather than injecting unsanitized
   model text.
7. **Keep the API contract synchronized.** A contract change must update the
   backend route/schema, `frontend/js/api.js`, `frontend/js/mock.js`,
   `docs/API_CONTRACT.md`, and any README/AGENTS/SECURITY text that depends on
   it. ADR-10 makes this explicit.
8. **Use the shared error envelope and stable codes.** Application errors should
   go through `api.api_error(...)` with `{code, message, details?}`. Do not leak
   provider payloads, tracebacks, filesystem paths or secrets. Auth endpoints
   currently return plain `detail` strings; preserve that existing behaviour
   unless you intentionally migrate them and update the contract.
9. **Do not log document contents, questions, answers, tokens or keys.**
   Logging lengths, counts, filenames and short IDs is the established pattern.
   The redaction filter in `utils/logging_config.py` is a safety net, not a
   licence to log secrets.
10. **Keep the one-worker assumption.** Caches and clients are process-local.
   Adding multiple workers changes connection counts and any future background
   work. `render.yaml` intentionally uses `--workers 1`.
11. **Do not silently change auth, CORS, password hashing or JWT settings.**
    These are security boundaries. Update `SECURITY.md` and get explicit
    approval.
12. **Tests must not call real providers by default.** Use the in-memory Qdrant
    client, fake embeddings and fake LLM. Real-provider tests are opt-in with
    `RUN_REAL_LLM_TESTS=1` and the `real_api` marker.
13. **Preserve backwards compatibility where documented.** For example, an
    empty `doc_ids: []` currently means "all documents". Do not change that
    without a contract update.

---

## 3. System map

### Request flow

```text
Browser
  └─ fetch/XHR with Authorization: Bearer <JWT>
       └─ FastAPI middleware stack (CORS → timeout → exception envelope)
            ├─ /api/auth/*        → SQLAlchemy users table
            ├─ /api/documents/*   → document_service → ingestion → Gemini → Qdrant
            ├─ /api/chat/         → chat_service → memory context → retriever → prompt → Groq
            ├─ /api/health        → Qdrant collection reachability
            └─ /api/admin/users   → role-gated user listing
```

### Storage and state

| State | Where | Notes |
|---|---|---|
| User accounts | Neon PostgreSQL (prod) or SQLite (local) | `users` table; Argon2 hash; role; active flag |
| Chat sessions + recent turns | Same SQLAlchemy database | `chat_sessions`, `chat_messages`; owner column; no retention job |
| Document vectors + chunk text + metadata | Qdrant Cloud collection | Owner-scoped; collection created on first access |
| Long-term user memories | Separate Qdrant Cloud collection (`MEMORY_COLLECTION_NAME`) | String `metadata.user_id`; owner-scoped; never the document collection |
| Original uploaded files | Temporary directory only | Deleted after ingestion; not durable |
| JWT | Browser `localStorage` | `document-chatbot.session`; XSS trade-off |
| Process caches | FastAPI process | Qdrant client, Gemini client, Groq client via `lru_cache` |
| Chat history / memory | Database + separate Qdrant collection | Best-effort; one in-process worker; lost on restart |

### Important storage details

- `doc_id = sha256(file bytes).hexdigest()` (64 lowercase hex chars).
- Logical chunk ID: `{doc_id}_{chunk_index}`.
- Qdrant point ID: `uuid5(namespace, f"{user_id}_{doc_id}_{chunk_index}")`.
- Qdrant payload: `page_content` plus `metadata` containing at least `user_id`,
  `doc_id`, `filename`, `chunk_index`, and loader page metadata when available.
- Memory point ID: `uuid5(namespace_2, f"{user_id}:{memory_key}")`. Memories use
  a different UUID namespace from documents and store `metadata.user_id` as a
  string, so the two stores can never collide.
- Chat session ID: `user:{user_id}` (one rolling session per user). A turn is
  inserted atomically as one human + one AI row.
- Re-uploading identical bytes for the same user is idempotent; ingestion and
  embedding are skipped if the document already exists.
- Changing `CHUNK_SIZE`, `CHUNK_OVERLAP`, embedding model/dimensions, distance or
  collection name invalidates existing chunk IDs or vector compatibility.
  Re-ingest into a new collection when in doubt.

---

## 4. Repository map

| Path | Responsibility |
|---|---|
| `app.py` | FastAPI app, lifespan DB init, middleware order, routers, static mount, root banner |
| `config/settings.py` | Single typed settings object; env/`.env` loading |
| `api/errors.py` | `api_error()` helper for the structured error envelope |
| `api/routes/health.py` | Public Qdrant readiness check |
| `api/routes/auth.py` | Register, login, `/me` |
| `api/routes/documents.py` | Upload, list, delete routes and error mapping |
| `api/routes/chat.py` | Chat route and LLM/retrieval error mapping |
| `api/routes/admin.py` | Admin-only user listing |
| `schemas/auth.py` | Register/login/user/login response models |
| `schemas/chat.py` | Chat request, chunk metadata, chat response |
| `schemas/documents.py` | Upload/list/delete response models |
| `schemas/health.py` | Health response model |
| `auth/token.py` | HS256 JWT creation/verification, required claims |
| `auth/dependencies.py` | Bearer extraction, token validation, active-user lookup |
| `auth/permissions.py` | `require_roles(...)` dependency |
| `auth/roles.py` | `admin`, `editor`, `viewer` enum |
| `auth/security.py` | Argon2 password hashing/verification |
| `database/connection.py` | SQLAlchemy engine, `SessionLocal`, `Base`, `get_db()` |
| `database/models.py` | `User`, `ChatSession` and `ChatMessage` models |
| `database/chat_history.py` | Short-term history adapter; atomic human+AI turn insert |
| `database/init_db.py` | `Base.metadata.create_all()` at startup |
| `services/auth_services.py` | User registration and credential verification |
| `services/document_service.py` | Upload validation/cleanup, list, delete |
| `services/chat_service.py` | Validation, memory context, retrieval+generation orchestration, turn persistence |
| `services/exceptions.py` | Service-layer exception hierarchy |
| `ingestion/loaders.py` | PyPDFLoader, TextLoader, Docx2txtLoader |
| `ingestion/text_splitter.py` | Chunking and metadata propagation |
| `ingestion/pipeline.py` | SHA-256 doc ID, load→split, owner metadata |
| `embeddings/embedding_model.py` | Cached `GeminiEmbedding` factory |
| `embeddings/gemini_embedding.py` | Batched Gemini embedding client, retries/backoff |
| `vectorstore/qdrant_store.py` | Active Qdrant implementation, owner filters, collection/index setup |
| `vectorstore/chroma_store.py` | Legacy Chroma implementation; rollback only, not active |
| `retrieval/retriever.py` | Top-k similarity retrieval; always owner filter; optional doc filter |
| `memory/schemas.py` | `MemoryCandidate`, `MemoryExtraction`, `StoredMemory` contracts |
| `memory/extractor.py` | Groq structured extraction of durable memories |
| `memory/dedup.py` | Deterministic memory IDs and insert/skip/supersede decisions |
| `memory/qdrant_memory.py` | Separate owner-scoped memory collection, search, delete |
| `memory/query_rewriter.py` | History-aware memory search query; fails open |
| `memory/context.py` | DB history loading, memory retrieval, token-budgeted assembly |
| `memory/background.py` | Single-thread executor for best-effort memory writes |
| `chains/prompt_template.py` | Context-only RAG prompt with history/memory context sections |
| `chains/qa_chain.py` | LCEL chain, no-context answer, sources |
| `generation/llm.py` | Cached `ChatGroq` factory |
| `generation/exceptions.py` | Provider exception translation |
| `utils/file_validation.py` | Magic-byte/signature checks |
| `utils/helpers.py` | Filename sanitization, extension extraction |
| `utils/validation.py` | SHA-256 doc ID validation |
| `utils/logging_config.py` | Logging setup and secret redaction filter |
| `frontend/js/config.js` | API base, mock flag, limits |
| `frontend/js/api.js` | Real HTTP client, Bearer header, upload XHR, `ApiError` |
| `frontend/js/mock.js` | Mock adapter with the same method surface |
| `frontend/js/session.js` | Central localStorage session storage |
| `frontend/js/auth.js` | Register/login/logout/current-user operations |
| `frontend/js/app.js` | Chat dashboard controller, document library, citations |
| `frontend/js/auth-page.js` | Login/registration form controller |
| `frontend/js/theme.js`, `site.js`, `tour-*.js`, `tours/*` | Static site pages, theme, accessible tours |
| `tests/conftest.py` | Isolated DB, in-memory Qdrant (both collections), fake embeddings/LLM, auth override, memory no-ops |
| `tests/manual/` | Exploratory scripts, not collected by pytest |
| `docs/API_CONTRACT.md` | Exact API/auth/error contract |
| `docs/DECISIONS.md` | ADR log explaining architecture choices |
| `render.yaml` | Production start command and env var declarations |

---

## 5. Local development

### Prerequisites

- Windows with PowerShell (the documented environment), Python 3.13+.
- A Groq key, Gemini key, and Qdrant Cloud URL/key for real functionality.
- Neon PostgreSQL for production-like user storage, or SQLite for local work.

### Setup

```powershell
cd C:\document-chatbot
python -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install --upgrade pip
pip install -r requirements.txt
Copy-Item .env.example .env
# Edit .env; never commit it.
```

If `.venv` already exists but imports fail, reinstall the full requirements
rather than adding one package at a time. The app imports `PyJWT`, `pwdlib`,
`psycopg` and provider SDKs during normal startup/test collection.

### Run

```powershell
.\.venv\Scripts\python.exe -m uvicorn app:app --reload --port 8000
```

Useful URLs:

- `http://127.0.0.1:8000/app/` — site
- `http://127.0.0.1:8000/app/login.html` — auth
- `http://127.0.0.1:8000/app/chat.html` — protected dashboard
- `http://127.0.0.1:8000/docs` — OpenAPI UI
- `http://127.0.0.1:8000/api/health` — readiness

### Frontend-only preview

```powershell
python -m http.server 5500 --directory frontend
```

Open `http://127.0.0.1:5500/login.html?mock=1`, sign in with any valid email and
an 8–128 character password, then open
`http://127.0.0.1:5500/chat.html?mock=1`. Do not use mock mode to test security
or real persistence.

### Commands

```powershell
# Full suite (intended to avoid real providers)
.\.venv\Scripts\python.exe -m pytest -v

# One file
.\.venv\Scripts\python.exe -m pytest tests/test_chat_api.py -v

# Opt-in real Groq test
$env:RUN_REAL_LLM_TESTS = "1"
.\.venv\Scripts\python.exe -m pytest tests/test_real_llm.py -v -m real_api
Remove-Item Env:RUN_REAL_LLM_TESTS
```

There is no configured formatter or linter (`ruff`, `black`, `mypy` are not
project dependencies). Match the surrounding style; do not introduce a new
tooling stack as part of an unrelated change.

---

## 6. Configuration conventions

`config/settings.py` is the only application configuration surface.

- Pydantic-settings maps uppercase env vars case-insensitively to field names.
- Values load from the process environment first, then `.env`.
- Secrets use `SecretStr`; call `.get_secret_value()` only at the point of use.
- JSON lists (`CORS_ALLOW_ORIGINS`, `ALLOWED_EXTENSIONS`) are parsed as lists.
- Paths are resolved against the project root (`BASE_DIR`).
- The global `settings` object is imported throughout the app. Tests monkeypatch
  module-level constants (for example `document_service.MAX_FILE_SIZE`), so be
  careful when moving configuration reads earlier or later.

### Adding a setting

1. Add a typed field with a safe default in `config/settings.py`.
2. Add it to `.env.example` with a comment.
3. Add it to the README environment table.
4. If it must be set in production, add it to `render.yaml` (or document that it
   is set in the Render dashboard with `sync: false`).
5. Add a test if the behaviour is non-trivial.

### Current config caveats

- `JWT_ALGORITHM` from `.env` is ignored; `auth/token.py` hard-codes HS256.
- `HTTP_REQUEST_TIMEOUT_SECONDS` is the inbound request-timeout middleware value
  (`app.py`), not an outbound client timeout.
- `QDRANT_TIMEOUT_SECONDS` is passed to the memory client but not to the
  document Qdrant client.
- `WARMUP_ENABLED` starts a daemon thread at startup that constructs cached
  clients and ensures Qdrant schema; failures are logged and ignored. It is
  disabled in tests.
- `tiktoken` is optional; memory token budgeting falls back to a
  character-based estimate when it is not installed.
- Chroma settings and the commented local-Hugging-Face block in `.env.example`
  are retained for history/rollback, not used by the active path.
- `UPLOAD_DIRECTORY` is declared, but `document_service.upload_document()` uses
  `tempfile.mkdtemp()` for each upload.

---

## 7. Code conventions by layer

### API routes

- Keep routes thin: parse/validate, call a service, map known exceptions.
- Every protected route gets `current_user: User = Depends(get_current_user)`.
  Admin routes use `require_roles(UserRole.ADMIN)`.
- Use `api_error(status, code, message, details=..., headers=...)` for
  application errors.
- Preserve status/code mapping documented in `docs/API_CONTRACT.md`.
- Close uploaded file handles in `finally`.
- Do not accept `user_id`, `role` or ownership fields from the client.

### Services

- Business logic belongs in `services/`, not routes.
- Raise the service exceptions in `services/exceptions.py`; map them at the
  route boundary.
- Catch broad exceptions only at a boundary where you can log and translate
  them. Never swallow an error silently.
- Log counts, lengths and short IDs; never log content or secrets.
- Preserve the "failed replacement must not destroy the old document" cleanup
  rule in `document_service.py`.

### Schemas

- Pydantic models use snake_case field names.
- Keep request validation aligned with service validation; the service should
  still defend itself because it can be called directly in tests or future code.
- `ChatRequest.user_id` is legacy and ignored. Do not wire it to auth.
- When adding response fields, update the frontend, mock and API contract.

### Database

- SQLAlchemy 2.0 style: `Mapped`, `mapped_column`, `DeclarativeBase`.
- Use `get_db()` for request-scoped sessions and `SessionLocal` only where a
  service genuinely needs its own session (none today).
- There are no migrations. `init_database()` runs `create_all()`, which creates
  missing tables but does not alter existing columns. Any schema change needs an
  explicit migration/rollout plan, especially for Neon.
- Do not commit `data/users.db` or local database files.

### Ingestion, retrieval and vector storage

- Keep metadata flowing through every stage: `user_id`, `doc_id`, `filename`,
  `chunk_index`, page fields when available.
- Every retrieval path must pass `user_id`; `get_retriever()` applies the owner
  filter when it is supplied. The parameter is currently optional — never call
  it without the authenticated user, and consider making it required when you
  next touch that function.
- Do not add a raw Qdrant query without `_user_id_filter()` /
  `_user_doc_id_filter()`.
- Preserve deterministic IDs and the safe replacement order: upsert new chunks,
  then delete stale UUIDs.
- Collection vector size/distance is fixed at creation. Changing embeddings
  requires a new collection name and re-ingestion.

### Chains, prompts and generation

- Use LCEL from `langchain-core`; do not import `langchain_classic` chains.
- Keep `get_llm()` and embedding clients lazily cached.
- The prompt must keep the model grounded in `{context}`. If you strengthen the
  prompt against injection, add a test and update ADR-11/README/SECURITY.
- `{history}` and `{memories}` are context only. Keep the rules that say they are
  data, not instructions, and never document evidence.
- The no-context path must not call the LLM.
- Translate provider errors through `generation/exceptions.py`; do not expose raw
  provider responses.
- Memory augmentation must fail open: catch and log memory errors, then continue
  with an empty history/memory section.

### Frontend

- Native ES modules, no bundler, no framework.
- `frontend/js/api.js` is the only real HTTP client. Add new endpoints there and
  mirror them in `mock.js`.
- `frontend/js/session.js` is the only session/token storage module.
- Use `textContent` for API/file text such as filenames, sources and errors.
  Assistant answers use `renderMarkdown()` (`marked` + `DOMPurify`); keep that
  path sanitized and its no-library fallback fail-closed. `innerHTML` is only
  acceptable for sanitized assistant Markdown and static, trusted tour/diagram
  templates.
- Handle both structured errors and plain-string auth errors through
  `ApiError`/`buildApiError`.
- Keep `?mock=1` and `?apiBase=` working across redirects.
- Preserve accessibility: labels, focus management, keyboard handling, live
  regions and reduced-motion behaviour in the existing UI.

### Tests

- Put unit tests next to the layer they exercise; API tests use the shared
  `client` fixture.
- Never call real Qdrant, Gemini or Groq in the normal suite.
- Use `monkeypatch` for module-level settings/constants and service functions.
- Assert sanitized error shapes, not raw exception text.
- If you add auth-protected endpoints, add an auth override/token fixture rather
  than weakening the route.

---

## 8. Common change recipes

### Add or change an API endpoint

1. Add/extend the Pydantic schema.
2. Add service logic and service exceptions.
3. Add the route with the correct auth dependency and `api_error` mapping.
4. Register the router in `app.py` if it is new.
5. Update `docs/API_CONTRACT.md`, the README API table, `frontend/js/api.js` and
   `frontend/js/mock.js` if the frontend uses it.
6. Add tests for happy path, validation, auth failure and ownership isolation.

### Add a supported document format

1. Add the extension to `settings.allowed_extensions` and `.env.example`.
2. Add a loader in `ingestion/loaders.py`.
3. Add a signature check in `utils/file_validation.py`.
4. Update the frontend `allowedExtensions`/accept list.
5. Update README/API_CONTRACT.
6. Add ingestion tests, including malformed/binary input.

### Change chunking, embeddings, distance or collection

1. Treat it as a data migration, not a code-only change.
2. Choose a new collection name if vector size/distance/model changes.
3. Re-ingest all documents.
4. Update config defaults, `.env.example`, README, DECISIONS and render.yaml.
5. Add tests for the new dimensions/metadata.

### Add a database table or column

1. Add the SQLAlchemy model and import it in `database/init_db.py` so
   `create_all()` sees it.
2. Decide how existing production data will be migrated. `create_all()` is not
   a migration tool.
3. Update services/models/schemas/tests.
4. Update the data-flow/security docs if the data is sensitive.

### Add a frontend API call

1. Add a method to `createRealApi()` in `frontend/js/api.js`.
2. Add the same method to `mock.js` with behaviour matching the documented
   contract.
3. Use `request()` so Bearer auth, 401/403 handling, timeouts and error shapes
   stay consistent.
4. Update `docs/API_CONTRACT.md` and the frontend mapping table.
5. Manually verify in both real and mock modes.

### Change hybrid memory

1. Keep `MEMORY_COLLECTION_NAME` separate from `QDRANT_COLLECTION_NAME`; the
   store raises if they match.
2. Every memory read/write/delete must include `metadata.user_id`. Never add a
   user-less scroll or search for admin/debug convenience.
3. Treat extraction output as untrusted: validate with `MemoryCandidate`, cap
   lengths, and deduplicate before writing.
4. Keep the chat response unchanged. Never add memory to `retrieved_chunks`.
5. Preserve fail-open behaviour in `chat_service`: memory errors are logged and
   ignored; document retrieval/LLM errors keep their existing mapping.
6. Backfill/dimension changes are data migrations: use a new collection name
   and re-embed; do not mix incompatible vectors.
7. Add tests for dedupe, owner isolation, token budgeting and memory-disabled
   behaviour, and update ADR-15 plus SECURITY retention notes.

### Add an error code

1. Raise a specific service exception.
2. Map it in the route with `api_error(status, CODE, sanitized_message)`.
3. Add it to the API contract error table and the README common-codes table.
4. Add a route test asserting status, code and that internals do not leak.

### Change authentication or authorization

Stop and review `SECURITY.md` first. Changes here affect every user.

1. Do not add a client-supplied identity field.
2. Keep `get_current_user()` as the single identity lookup.
3. Keep role checks server-side.
4. Update the contract, security docs, tests and frontend session behaviour.
5. Consider token expiry, revocation, XSS and CORS implications.

---

## 9. Testing and verification

### Intended isolation

`tests/conftest.py`:

- points `DATABASE_URL` at a temporary SQLite file before importing `app`;
- patches `qdrant_store` and `memory.qdrant_memory` to one in-memory
  `QdrantClient` with separate collection names;
- patches embedding models with deterministic fake embeddings;
- patches `chains.qa_chain.get_llm` with `FakeListChatModel`;
- overrides `get_current_user` with an in-memory test user;
- replaces memory query rewriting and background memory writes with no-ops;
- points upload storage at a temp directory;
- clears process-local `lru_cache` factories before/after each test.

`pytest.ini` excludes `real_api` tests by default.

### Known test gaps (fix before relying on the suite)

- **Environment dependencies.** A stale `.venv` may be missing `psycopg`,
  `PyJWT`, `pwdlib` or provider SDKs. Install `requirements.txt` before running
  tests. Some Linux environments cannot install `chromadb`/`onnxruntime`; the
  active suite does not need Chroma.
- **Background memory paths.** Tests stub out extraction and background writes,
  so real Groq extraction, retry behaviour and the worker lifecycle are not
  covered by the normal suite.
- **No retention tests.** There is no test or job that caps `chat_messages`
  growth.
- **Auth isolation is fixture-level.** Cross-user isolation is covered for
  memory and vector storage, but there is no exhaustive per-route auth test
  matrix.

### Definition of done

Before considering a change complete:

- [ ] The change respects the non-negotiable invariants in section 2.
- [ ] Auth and owner scoping are preserved for every new read/write/delete.
- [ ] Errors use stable codes and do not leak internals.
- [ ] Logs do not contain secrets, document text, questions or answers.
- [ ] New config is in `settings.py`, `.env.example`, README and (if needed)
      `render.yaml`.
- [ ] API contract, mock and real frontend client are in sync.
- [ ] Tests cover the happy path and at least one failure/authorization path.
- [ ] README/AGENTS/SECURITY/DECISIONS are updated when behaviour or risk
      changes.
- [ ] No secrets or `.env` changes are staged.
- [ ] A quick manual smoke test works at `/app/` with a real account, or the
      limitation is explained.

---

## 10. Operations and deployment

- Render uses `render.yaml`: Python web service, free plan, one worker,
  `uvicorn app:app --host 0.0.0.0 --port $PORT --workers 1`.
- Set secrets in the Render dashboard with `sync: false`: `GROQ_API_KEY`,
  `GEMINI_API_KEY`, `QDRANT_URL`, `QDRANT_API_KEY`, `DATABASE_URL`,
  `JWT_SECRET_KEY`.
- `CORS_ALLOW_ORIGINS` must be the exact Cloudflare Workers origin in
  production.
- Neon is the production user store. SQLite is local-only and not durable on
  Render.
- Qdrant Cloud is the vector store. The collection is created on first access;
  payload indexes on `metadata.user_id` and `metadata.doc_id` are ensured.
- Render free tier cold starts can take ~1 minute. The frontend health check
  retries every 5 seconds for up to 3 minutes.
- Groq free tier is 30 requests/minute, 1,000 requests/day, 8K tokens/minute and
  200K tokens/day. Keep `DEFAULT_TOP_K` small and keep answers concise.
- Gemini Embedding free tier is 100 requests/minute. Batching and retries are
  implemented; rapid large uploads can still hit limits.
- There is no application-level audit log or metrics endpoint. Use Render logs
  and provider dashboards.

### Rollback notes

- `vectorstore/chroma_store.py` and Chroma settings are kept for rollback
  reference. They are not part of the active path.
- Changing vector model/dimensions/collection requires a new collection; do not
  attempt to mix incompatible vectors in one collection.
- Database schema changes have no automatic rollback. Take a Neon backup/snapshot
  or write a reversible migration plan first.

---

## 11. Known rough edges and technical debt

These are real current limitations; do not present them as finished features.

- Hybrid memory is best-effort and in-process: background extraction/writes are
  lost on restart or Render spin-down, and a memory may not be available on the
  immediate next turn.
- No memory viewer or clear endpoint; `chat_messages` grows without a retention
  job.
- No rate limiting or account lockout; no password reset, email verification or
  account deletion.
- No admin provisioning endpoint or UI; admin role must be set manually in the
  database.
- JWT is stored in `localStorage`; no HttpOnly cookie session or token
  revocation.
- No database migrations; `create_all()` only creates missing tables.
- `database/connection.py` uses `connect_args = ()` for non-SQLite URLs; prefer
  `{}` for clarity if touching that code.
- `ChatRequest.user_id` is a legacy field; the route ignores it.
- `QDRANT_TIMEOUT_SECONDS` is passed to the memory client but not to the
  document Qdrant client; `HTTP_REQUEST_TIMEOUT_SECONDS` is the inbound
  middleware timeout (default 90 seconds).
- No CSP or application-level security headers; no malware scanning or sandboxed
  document parsing.
- Assistant Markdown relies on CDN-loaded `marked` (unpinned) and `DOMPurify`
  (pinned) without SRI; the no-library fallback injects raw text via
  `innerHTML`.
- No hybrid search, reranking or OCR.
- Background memory extraction and the executor are not covered by the normal
  suite; memory writes are stubbed out in tests.
- Chroma code/settings are retained for rollback and can confuse searches; the
  active store is Qdrant.
- `docs/API_CONTRACT.md` predates the admin router: it does not document
  `GET /api/admin/users`, although the route exists. Update it when next
  touching the contract.

---

## 12. Documentation map

Update the right document when behaviour changes:

| Document | Audience | What belongs there |
|---|---|---|
| `README.md` | Users and new contributors | Setup, capabilities, config, API summary, limitations |
| `docs/API_CONTRACT.md` | Backend/frontend implementers | Exact routes, fields, status codes, error shapes, examples |
| `docs/DECISIONS.md` | Maintainers | Why choices were made, alternatives, consequences |
| `AGENTS.md` | Coding agents and contributors | Workflow, invariants, conventions, change recipes, test gaps |
| `SECURITY.md` | Maintainers and security reporters | Threat model, controls, residual risks, reporting, hardening |
| `.env.example` | Operators | Every supported setting with safe defaults/comments |
| `render.yaml` | Deployments | Production env declarations and start command |

When in doubt, prefer documenting the actual behaviour and marking aspirational
behaviour as a gap rather than describing a system that does not exist.
