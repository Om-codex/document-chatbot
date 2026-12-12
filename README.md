# Document Chatbot

Ask grounded questions about your own PDF, TXT and DOCX files. The backend is a
FastAPI RAG service deployed on Render; the frontend is plain HTML/CSS/JS hosted
on Cloudflare Workers.

- Live frontend: <https://document-chatbot.omm512462.workers.dev/>
- API contract and endpoint details: [`docs/API_CONTRACT.md`](docs/API_CONTRACT.md)
- Engineering decisions: [`docs/DECISIONS.md`](docs/DECISIONS.md)
- Working guide for coding agents: [`AGENTS.md`](AGENTS.md)
- Security policy and threat model: [`SECURITY.md`](SECURITY.md)

> **Current scope:** authenticated document question answering with hybrid
> memory: recent turns are stored in the app database and durable user
> preferences are stored in a separate Qdrant collection. Document chunks remain
> the only answer evidence. See [Limitations](#limitations).

## What it does

- Creates email/password accounts and signs users in with a JWT Bearer token.
- Accepts PDF, TXT and DOCX uploads up to 10 MB per file, validates file
  signatures, and removes temporary files after ingestion. The dashboard can
  also paste plain text, which is uploaded as a `.txt` document.
- Splits documents into overlapping chunks, embeds them with Google Gemini, and
  stores vectors plus metadata in Qdrant Cloud.
- Answers questions using only the authenticated user's retrieved chunks, and
  returns the source chunks with filename and page metadata.
- Remembers recent conversation turns per user and extracts durable preferences
  into a separate Qdrant collection. Memory is best-effort, owner-scoped and
  never replaces document evidence.
- Scopes every document and chat operation to the authenticated user. A guessed
  `doc_id` cannot be used to read or delete another account's chunks.
- Exposes a cheap public health endpoint and a consistent error envelope for
  document and chat failures.

## Stack

| Layer | Technology |
|---|---|
| API | FastAPI + Uvicorn |
| Orchestration | LangChain 1.x (LCEL) |
| Authentication | JWT Bearer tokens (PyJWT, fixed HS256) with Argon2 password hashing (pwdlib) |
| User database | Neon PostgreSQL via SQLAlchemy + psycopg v3 (`postgresql+psycopg://`); SQLite fallback for local development |
| Vector store | Qdrant Cloud (768-dim, Cosine distance, per-user metadata filters) |
| Memory | Recent turns in SQLAlchemy (Neon/SQLite); long-term memories in a separate Qdrant collection |
| Chat model | Groq `openai/gpt-oss-120b` (temperature 0, 2 retries) |
| Embeddings | Google Gemini `gemini-embedding-2` API (768-dim, normalized) |
| Frontend | Plain HTML, CSS, JavaScript (no build step) |
| Tests | pytest + FastAPI `TestClient`, isolated temp storage |

Verified on Python 3.13.14, Windows. The production process runs with one
Uvicorn worker; do not add multiple workers without revisiting the process-local
caches and background work.

## Architecture at a glance

```text
Browser (Cloudflare Workers, or /app in development)
   │  fetch + Authorization: Bearer <JWT>
   ▼
FastAPI (Render)
   ├── /api/auth        → SQLAlchemy → Neon PostgreSQL / local SQLite
   ├── /api/documents   → loader → splitter → Gemini embeddings → Qdrant
   ├── /api/chat        → memory (history + memories) → Qdrant retrieval → grounded prompt → Groq → answer + sources
   ├── /api/health      → Qdrant reachability only
   ├── /api/admin       → admin-only user listing
   └── /app             → static frontend mount (declared last)
```

Uploaded files are **not** kept as durable originals. They are streamed to a
temporary directory, parsed, embedded, stored as chunk text plus metadata in
Qdrant, and then deleted. The app database stores only user accounts today.

## Project layout

```text
document-chatbot/
├── app.py                     # FastAPI entrypoint, middleware, startup DB init, static mount
├── requirements.txt           # pinned, direct dependencies
├── .env.example               # documented settings, copy to .env
├── render.yaml                # Render deployment definition (one worker)
├── pytest.ini                 # default test selection
├── AGENTS.md                  # working guide for coding agents
├── SECURITY.md                # security policy and threat model
├── config/settings.py         # typed settings (env-driven)
├── api/
│   ├── errors.py              # {detail: {code, message, details?}} helper
│   └── routes/                # auth, documents, chat, health, admin routers
├── schemas/                   # request/response Pydantic models
├── auth/
│   ├── token.py               # JWT encode/decode and expiry handling
│   ├── dependencies.py        # Bearer extraction and current-user lookup
│   ├── permissions.py         # role-gated dependencies
│   ├── roles.py               # admin/editor/viewer enum
│   └── security.py            # password hashing/verification
├── database/
│   ├── connection.py          # SQLAlchemy engine/session (psycopg or SQLite)
│   ├── init_db.py             # creates tables at application startup
│   ├── chat_history.py        # short-term conversation storage (atomic turns)
│   └── models.py              # User, ChatSession and ChatMessage models
├── services/
│   ├── auth_services.py       # user registration and credential checks
│   ├── document_service.py    # upload, list, delete, cleanup
│   ├── chat_service.py        # validation, retrieval, LLM error mapping
│   └── exceptions.py          # service-level error types
├── ingestion/
│   ├── loaders.py             # PDF/TXT/DOCX loaders
│   ├── text_splitter.py       # chunking + metadata
│   ├── pipeline.py            # load → split → chunk metadata
│   └── exceptions.py
├── embeddings/
│   ├── embedding_model.py     # cached GeminiEmbedding factory
│   └── gemini_embedding.py    # Gemini Embedding API client (768-dim, batched)
├── vectorstore/
│   ├── qdrant_store.py        # active Qdrant Cloud wrapper
│   └── chroma_store.py        # legacy Chroma implementation (rollback only)
├── retrieval/retriever.py     # top-k retrieval with owner + optional doc filters
├── memory/
│   ├── schemas.py             # memory data contracts
│   ├── extractor.py           # Groq structured memory extraction
│   ├── dedup.py               # insert / skip / supersede decisions
│   ├── qdrant_memory.py       # separate owner-scoped memory collection
│   ├── query_rewriter.py      # history-aware memory search query
│   ├── context.py             # token-budgeted history + memory assembly
│   └── background.py          # single-thread memory write worker
├── chains/
│   ├── prompt_template.py     # grounded, context-only prompt
│   └── qa_chain.py            # LCEL chain and no-context answer
├── generation/
│   ├── llm.py                 # cached ChatGroq factory
│   └── exceptions.py          # provider error translation
├── utils/                     # logging, validation, file signatures, helpers
├── frontend/
│   ├── index.html             # landing page (site entry)
│   ├── login.html             # sign in / create account
│   ├── chat.html              # authenticated chatbot UI
│   ├── tour.html              # tour chooser + accessible tour dialog
│   ├── about.html             # motivation, architecture, decisions, limits
│   ├── css/
│   │   ├── styles.css         # chatbot UI styles
│   │   └── site.css           # landing, tours and About styles
│   └── js/
│       ├── config.js          # API base, mock switch and limits
│       ├── api.js             # HTTP client (fetch + XHR upload, Bearer header)
│       ├── mock.js            # optional demo adapter
│       ├── auth.js            # register/login/session operations
│       ├── auth-page.js       # login/signup form controller
│       ├── session.js         # single localStorage session store
│       ├── app.js             # authenticated dashboard controller
│       ├── theme.js           # shared theme controller for site pages
│       ├── site.js            # nav, scroll state and reveal behaviour
│       ├── tour-engine.js     # reusable accessible tour dialog
│       ├── tour-visuals.js    # CSS/HTML diagrams and app mockups
│       ├── tour-page.js       # tour chooser controller
│       ├── about.js           # interactive architecture diagram
│       └── tours/
│           ├── rag-tour.js    # 12-step engine tour content
│           └── app-tour.js    # 8-step app tour content
├── docs/
│   ├── API_CONTRACT.md        # source of truth for API behaviour
│   └── DECISIONS.md           # architecture decision record log
└── tests/
    ├── conftest.py            # temp storage, fake embeddings, fake LLM
    ├── test_documents_api.py
    ├── test_chat_api.py
    ├── test_vectorstore.py
    ├── test_ingestion.py
    ├── test_error_handling.py
    ├── test_gemini_embedding.py
    ├── test_password_hashing.py
    ├── test_memory.py         # hybrid memory, dedupe, budgeting, isolation
    ├── test_real_llm.py       # opt-in real Groq test
    └── manual/                # exploratory scripts (not collected)
```

## Setup (Windows PowerShell)

```powershell
cd C:\document-chatbot
python -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install --upgrade pip
pip install -r requirements.txt
Copy-Item .env.example .env
# Edit .env and set the required keys listed below.
```

The project requires Python 3.13 or newer in practice. Install the full
`requirements.txt`; a partially populated virtual environment can fail at import
time (for example if `psycopg`, `PyJWT` or `pwdlib` is missing).

## Run

```powershell
.\.venv\Scripts\python.exe -m uvicorn app:app --reload --port 8000
```

- Site: <http://127.0.0.1:8000/app/>
- Sign in / create account: <http://127.0.0.1:8000/app/login.html>
- Chatbot (sign-in required): <http://127.0.0.1:8000/app/chat.html>
- Tours: <http://127.0.0.1:8000/app/tour.html> (`?tour=rag` or `?tour=app`)
- About: <http://127.0.0.1:8000/app/about.html>
- API docs: <http://127.0.0.1:8000/docs>
- Root: <http://127.0.0.1:8000/> (JSON service banner)

The **Sources** box in the composer sets how many chunks are retrieved and passed
to the LLM (1–20, default 3). The value is clamped to that range and remembered in
the browser via `localStorage`.

The header toggle switches between light and dark themes. It follows the OS
preference on first visit, then remembers the user's choice in `localStorage`.
The chatbot's toggle is self-contained in `chat.html`; the landing, tour and About
pages use `js/theme.js`, which applies the saved theme before first paint. Both
share the same storage key. If a control appears unresponsive after an update,
hard-refresh the page (`Ctrl+Shift+R`) to drop cached CSS/JS, and make sure you are
using the `/app/` URL rather than opening a `frontend/*.html` file directly.

Run **one** Uvicorn worker in development. The frontend uses native ES modules,
so it must be served over HTTP rather than opened from the filesystem.

### Frontend-only preview (no backend)

```powershell
python -m http.server 5500 --directory frontend
```

Open <http://127.0.0.1:5500/login.html?mock=1>, sign in with any valid email and
8–128 character password, then open
<http://127.0.0.1:5500/chat.html?mock=1>. The landing, tour and About pages are
static and do not call the API. Without `?mock=1` the chatbot calls the real API
at the same origin and requires a real account. When the UI is served from another
origin, pass `?apiBase=http://127.0.0.1:8000` and allow that origin in
`CORS_ALLOW_ORIGINS`.

Mock triggers: a filename containing `fail` fails that upload; a question
containing `rate limit` returns a 429; deleting every document leaves chat with a
`NO_DOCUMENTS` error. Mock mode is for UI development only; it is not a security
boundary and must never be used to protect real data.

## Site pages and tours

- `frontend/index.html` introduces the project and links into the chatbot.
- `frontend/login.html` provides sign-in and registration; the dashboard redirects
  there until `GET /api/auth/me` confirms a valid JWT.
- `frontend/tour.html` offers two optional tours. The engine tour has 12 steps
  across ingestion, retrieval and generation, including the real system prompt
  from `chains/prompt_template.py`. The app tour has 8 steps based on the actual
  UI controls in `chat.html` and behaviour in `js/app.js`.
- Tour progress is stored per tour under `document-chatbot.tour.rag` and
  `document-chatbot.tour.app` (`in-progress`, `completed` or `skipped`). Tours
  never open without a button press or an explicit `?tour=` link, and can be
  replayed from the tour page, the site navigation or the About page.
- Tour content lives in `js/tours/`; the dialog, keyboard handling and focus
  management live in `js/tour-engine.js`. Diagrams and app mockups are HTML/CSS,
  not screenshots.

## Configuration

Settings live in `config/settings.py` and are read from environment variables or
`.env` (case-insensitive). Copy `.env.example` to `.env` and set at minimum:

```dotenv
GROQ_API_KEY=...
GEMINI_API_KEY=...
QDRANT_URL=...
QDRANT_API_KEY=...
JWT_SECRET_KEY=...
DATABASE_URL=postgresql+psycopg://USER:PASSWORD@HOST/DBNAME?sslmode=require
CORS_ALLOW_ORIGINS=["https://your-frontend.example"]
```

`JWT_SECRET_KEY` must be at least 32 bytes. Generate one with:

```powershell
python -c "import secrets; print(secrets.token_urlsafe(48))"
```

`DATABASE_URL` is optional for offline development (SQLite fallback), but must be
set for the Neon-backed deployment. Use the `postgresql+psycopg://` scheme; the
old `postgresql+psycopg2://` scheme is no longer supported.

### Environment variables

| Variable | Default | Notes |
|---|---|---|
| `GROQ_API_KEY` | — | <https://console.groq.com/keys> |
| `GEMINI_API_KEY` | — | <https://aistudio.google.com/app/apikey> |
| `QDRANT_URL` | — | Qdrant Cloud cluster URL |
| `QDRANT_API_KEY` | — | Qdrant Cloud API key |
| `JWT_SECRET_KEY` | — | Required; at least 32 bytes; fixed HS256 signing secret |
| `DATABASE_URL` | `sqlite:///data/users.db` | Use `postgresql+psycopg://...` for Neon; SQLite is a local fallback |
| `JWT_ACCESS_TOKEN_EXPIRE_MINUTES` | `30` | Lifetime of the access token inside the JWT |
| `CORS_ALLOW_ORIGINS` | `["*"]` | JSON list. Use an exact origin in production |
| `APP_NAME` / `APP_VERSION` | `Document Chatbot API` / `1.0.0` | Banner and OpenAPI metadata |
| `LOG_LEVEL` | `INFO` | `DEBUG`, `INFO`, `WARNING`, `ERROR` |
| `LLM_MODEL` | `openai/gpt-oss-120b` | Groq free tier; `gpt-oss-20b` is a lighter fallback |
| `LLM_TEMPERATURE` | `0` | Deterministic answers |
| `LLM_MAX_TOKENS` | `4096` | Maximum generated tokens; shared with reasoning tokens on gpt-oss models |
| `LLM_MAX_RETRIES` | `2` | Retries on transient provider errors |
| `LLM_TIMEOUT_SECONDS` | `60` | Per-request LLM timeout |
| `GEMINI_EMBEDDING_MODEL` | `gemini-embedding-2` | Google Gemini Embedding API model |
| `EMBEDDING_DIMENSIONS` | `768` | Embedding vector dimensions |
| `EMBEDDING_BATCH_SIZE` | `100` | Texts per Gemini API call |
| `EMBEDDING_MAX_RETRIES` | `6` | Retries on transient embedding failures |
| `EMBEDDING_INITIAL_BACKOFF_SECONDS` | `3.0` | Initial backoff for embedding retries |
| `NORMALIZE_EMBEDDINGS` | `true` | L2-normalize vectors to match Cosine distance |
| `QDRANT_COLLECTION_NAME` | `document_collection_v2_gemini` | Changing it requires re-ingestion |
| `QDRANT_DISTANCE` | `Cosine` | `Cosine` or `Dot`; fixed when the collection is created |
| `QDRANT_UPSERT_BATCH_SIZE` | `100` | Points per upsert request |
| `QDRANT_TIMEOUT_SECONDS` | `30` | Declared in settings; not currently passed to the Qdrant client |
| `HTTP_REQUEST_TIMEOUT_SECONDS` | `90` | Inbound request timeout enforced by middleware; keep above `LLM_TIMEOUT_SECONDS` |
| `WARMUP_ENABLED` | `true` | Warm clients/connections in the background at startup |
| `CHUNK_SIZE` / `CHUNK_OVERLAP` | `1000` / `200` | Changing them changes chunk IDs |
| `UPLOAD_DIRECTORY` | `data/uploads` | Declared path; uploads actually use a temp directory |
| `MAX_FILE_SIZE_BYTES` | `10485760` (10 MB) | Also enforced client-side |
| `MAX_FILENAME_LENGTH` | `200` | Sanitized filename cap |
| `UPLOAD_READ_CHUNK_SIZE` | `1048576` | Streaming read size while saving an upload |
| `ALLOWED_EXTENSIONS` | `[".pdf", ".docx", ".txt"]` | JSON list |
| `DEFAULT_TOP_K` / `MAX_TOP_K` | `3` / `20` | Retrieval depth |
| `MAX_QUESTION_LENGTH` | `4000` | Chat question limit |
| `MAX_SELECTED_DOCUMENTS` | `50` | Subset filter limit |
| `MEMORY_ENABLED` | `true` | Set to `false` to disable history prompting and long-term memory |
| `MEMORY_QUERY_REWRITE_ENABLED` | `true` | Adds one Groq call per turn when history exists |
| `MEMORY_COLLECTION_NAME` | `user_memory_gemini` | Separate from `QDRANT_COLLECTION_NAME`; never point both at one collection |
| `MEMORY_WINDOW_SIZE` | `6` | Recent messages loaded for context and extraction |
| `MEMORY_TOP_K` | `10` | Maximum long-term memory candidates |
| `MEMORY_SCORE_THRESHOLD` | `0.50` | Minimum similarity for memory retrieval |
| `MEMORY_TOKEN_BUDGET` | `2000` | Shared budget for history + memories |
| `MEMORY_LONG_TERM_RATIO` | `0.40` | Initial share reserved for long-term memories |

The `JWT_ALGORITHM` value is **not** configurable: `auth/token.py` always uses
HS256, regardless of an environment variable with that name. Chroma settings are
retained in `config/settings.py` for rollback only; Qdrant is the active store.

Changing `GEMINI_EMBEDDING_MODEL`, `EMBEDDING_DIMENSIONS`, `QDRANT_DISTANCE` or
`QDRANT_COLLECTION_NAME` requires a new collection and re-ingestion. Do not point
an existing collection at a different vector size.

Production overrides differ from the code defaults: `render.yaml` pins
`EMBEDDING_BATCH_SIZE=50`, `EMBEDDING_MAX_RETRIES=3`,
`EMBEDDING_INITIAL_BACKOFF_SECONDS=1.0`, `EMBEDDING_DIMENSIONS=768`,
`QDRANT_COLLECTION_NAME=document_collection_v2_gemini`, `QDRANT_DISTANCE=Cosine`
and the CORS origin. Check `render.yaml` before assuming a default applies in
production.

## API

All endpoints are under `/api`. Document, chat and validation errors use one
envelope:

```json
{ "detail": { "code": "INVALID_FILE_TYPE", "message": "Unsupported file format. Upload PDF, DOCX, or TXT.", "details": null } }
```

`details` is optional. FastAPI request-validation failures are normalized to
`422 VALIDATION_ERROR` with a list of field errors. Authentication endpoints
currently return a plain `{"detail": "..."}` string instead of the structured
envelope; see [`docs/API_CONTRACT.md`](docs/API_CONTRACT.md) for the exact shapes.

### Endpoints

| Method | Path | Auth | Purpose |
|---|---|---|---|
| `GET` | `/api/health` | public | Cheap readiness check (no model call) |
| `POST` | `/api/auth/register` | public | Create an account with email + password |
| `POST` | `/api/auth/login` | public | Verify credentials and return a JWT |
| `GET` | `/api/auth/me` | Bearer | Validate the token and return the public user |
| `GET` | `/api/documents/` | Bearer | List the signed-in user's indexed documents |
| `POST` | `/api/documents/upload` | Bearer | Upload **one** file (`multipart/form-data`, field `file`) |
| `DELETE` | `/api/documents/{doc_id}` | Bearer | Delete the user's vectors for that document |
| `POST` | `/api/chat/` | Bearer | Retrieve the user's chunks and generate an answer |
| `GET` | `/api/admin/users` | Bearer + `admin` role | List public user records |

### Common error codes

| HTTP | Code | Meaning |
|---|---|---|
| 400 | `INVALID_REQUEST` | Generic bad input |
| 400 | `NO_DOCUMENTS` | No documents are indexed for this user |
| 400 | `INVALID_DOCUMENT_SELECTION` | A selected `doc_id` is no longer indexed |
| 400 | `INVALID_DOCUMENT_ID` | Malformed `doc_id` |
| 401 | — | Missing, invalid or expired Bearer token; also invalid login |
| 403 | — | Authenticated but not permitted; keep the session |
| 404 | `DOCUMENT_NOT_FOUND` | Unknown `doc_id` for this user |
| 409 | — | Duplicate email on registration |
| 413 | `FILE_TOO_LARGE` | Per-file limit exceeded |
| 415 | `INVALID_FILE_TYPE` | Extension or signature not allowed |
| 422 | `EMPTY_DOCUMENT` | Empty or text-less file |
| 422 | `MALFORMED_DOCUMENT` | File could not be parsed / signature mismatch |
| 422 | `VALIDATION_ERROR` | Pydantic request validation |
| 429 | `LLM_RATE_LIMIT` | Groq rate limit; includes `Retry-After` when known |
| 500 | `DELETION_ERROR` | Vector deletion failed unexpectedly |
| 500 | `CHAT_ERROR` | Unexpected chat-service failure |
| 500 | `INTERNAL_ERROR` | Unexpected failure; never leaks stack traces or keys |
| 502 | `LLM_PROVIDER_ERROR` | Groq returned an error |
| 503 | `STORAGE_ERROR` | Vector store read/write failure |
| 503 | `RETRIEVAL_ERROR` | Retrieval pipeline failure |
| 503 | `LLM_NOT_CONFIGURED` | Missing or rejected `GROQ_API_KEY` |
| 504 | `LLM_TIMEOUT` | Model call exceeded `LLM_TIMEOUT_SECONDS` |
| 504 | `REQUEST_TIMEOUT` | Inbound request exceeded `HTTP_REQUEST_TIMEOUT_SECONDS` |

### Chat request and response

```json
{ "question": "What does chapter 3 say about caching?", "doc_ids": null, "k": 3, "reasoning_effort": null }
```

`doc_ids: null` (or omitted) searches all of the user's documents. A non-empty
array searches only those IDs; `[]` is treated as "all" for backward
compatibility. `k` is 1–20. `question` is trimmed and limited to 4,000
characters. `reasoning_effort` is optional (`low`, `medium`, `high`, or `null`
for the model default) and is applied only for gpt-oss models; the chat
workspace exposes it as a setting.

Any `user_id` field in the body is ignored. The server always uses the user ID
from the validated JWT.

The response contains `answer`, `total_chunks_retrieved`, and
`retrieved_chunks` (chunk content plus `metadata.user_id`, `doc_id`, `filename`,
`chunk_index`, `page`, `page_number`, `page_label`, and `total_pages`). Recent
turns and long-term memories are added server-side as prompt context only; the
request body is unchanged. `retrieved_chunks` may be empty; the LLM is then
skipped and the answer is the deterministic no-context message.

### Upload and deletion behaviour

Upload is synchronous and accepts a single file per request; the UI uploads
multiple selected files sequentially. Re-uploading identical bytes is
content-addressed and idempotent: if the same SHA-256 document already exists for
the user, ingestion and embedding are skipped. A failed brand-new upload removes
its partial vectors; a failed replacement cannot destroy the previous working
version.

Deletion validates the 64-character lowercase SHA-256 ID, removes the user's
vectors for that document, and returns a summary. Original files are temporary
during ingestion only and are not stored persistently.

### Admin endpoint

`GET /api/admin/users` requires a JWT whose user has `role = "admin"`. It returns
public user fields only (`id`, `email`, `role`, `is_active`). Registration always
assigns `editor`; there is no HTTP endpoint for creating or promoting an admin.
Grant the role manually in the database if you need to use this endpoint. See
[`SECURITY.md`](SECURITY.md) for the operational caveats.

## Authentication and session handling

The API is JWT Bearer based; the backend owns registration, login, hashing and
authorization. The frontend adds `frontend/login.html` (sign in / create
account) and guards the dashboard at `frontend/chat.html`.

1. `POST /api/auth/register` sends only `email` and `password`. Password length
   is **8–128 characters**, with no complexity policy. The backend assigns the
   role (`editor`); the form never sends or accepts one.
2. `POST /api/auth/login` returns `access_token`, `token_type: bearer` and the
   public user. `frontend/js/auth.js` persists them through the single storage
   module `frontend/js/session.js`.
3. `GET /api/auth/me` validates the session on dashboard load, reload and after
   login. `frontend/js/api.js` attaches `Authorization: Bearer <token>` to every
   protected document and chat request. Uploads use XHR and deliberately do not
   set `Content-Type`, so the browser supplies the multipart boundary.
4. `401 Unauthorized` clears the session and redirects to the sign-in page.
   `403 Forbidden` shows an access-denied message without logging the user out.
5. Logout is frontend-only: it clears the session. No backend logout endpoint
   exists or is needed. Tokens are not revoked server-side, so a stolen token
   remains valid until it expires.

The JWT contains `sub` (the user ID as a string), `iat` and `exp`. The signing
algorithm is fixed to HS256, the secret must be at least 32 bytes, and
`get_current_user()` requires the `sub` user to still exist and be active. There
is no refresh token.

**Token-storage trade-off.** The backend returns the JWT in the response body, so
the interim frontend keeps it in `localStorage` under
`document-chatbot.session`, centralized in `session.js`. `localStorage` is
readable by JavaScript and is therefore vulnerable to token theft through XSS;
this is **not** a fully secure cookie replacement. Passwords are never stored,
tokens are never logged, and tokens are never placed in URLs. Moving to
HttpOnly + Secure + SameSite cookies would require a backend change and is out of
scope for this integration.

The marketing pages, tours, `GET /api/health`, registration and login stay public;
only the document, chat and admin features require authentication.

### User storage and per-user isolation

User records live in the `users` table and contain:

- `id` — the user ID. The JWT carries it as the `sub` claim.
- `email` — normalized to lowercase and unique.
- `hashed_password` — an Argon2 hash. Plain passwords are never stored.
- `role` — assigned by the backend (`editor`); the UI never sends one.
- `is_active` — inactive accounts cannot authenticate.
- `created_at` — account creation time.

Token expiry is **not** a database column. It is the `exp` claim inside the signed
JWT (`iat` and `sub` are also in the token). The browser keeps the JWT and public
user fields in `document-chatbot.session`.

The deployed user store is **Neon PostgreSQL**, reached with SQLAlchemy and the
psycopg v3 driver through `postgresql+psycopg://...`. SQLite at
`data/users.db` remains the automatic fallback when `DATABASE_URL` is unset, so
local development can run without external database access. The two modes are
configured only by `DATABASE_URL`; no code change is needed to switch. SQLite is
not durable on Render and must not be used for production accounts.

Document isolation has two layers:

1. The API derives `user_id` from the validated JWT and passes it to every
   document/chat service call. The route never trusts a body-supplied `user_id`.
2. Each Qdrant chunk stores `metadata.user_id`; upload, list, delete and
   retrieval filters include that field, so one account cannot read or delete
   another account's chunks even when a `doc_id` is known.

## Reliability and error handling

- Uploads stream to a temporary file with a hard size limit; the file signature
  (magic bytes) is checked before ingestion. Filenames are sanitized to a safe
  basename and Windows-reserved names are handled.
- A failed upload removes partial vectors **only** for a brand-new document, so a
  failed replacement cannot destroy the previously working version.
- Duplicate detection: if a document with the same SHA-256 content hash already
  exists for the user in Qdrant, ingestion and embedding are skipped entirely.
- Deletion removes vectors from Qdrant. Original files are temporary during
  ingestion only and are not stored persistently.
- `init_database()` runs at startup so the `users`, `chat_sessions` and
  `chat_messages` tables are created on a fresh instance. If the database is
  unreachable the failure is logged and the app still starts, but DB-backed auth
  and memory requests will fail until it is reachable.
- Every inbound request is wrapped in a timeout (`HTTP_REQUEST_TIMEOUT_SECONDS`,
  default 90 seconds) and returns `504 REQUEST_TIMEOUT` when exceeded. This sits
  above the 60-second LLM timeout so a slow model call surfaces as `LLM_TIMEOUT`
  first. Raise it further only if uploads or provider calls legitimately need
  more time.
- On startup, cached clients and provider connections are warmed in a background
  thread (`WARMUP_ENABLED`, default true, best-effort and fail-open) so the
  first chat request does not pay the full one-time initialisation cost.
- Unhandled errors are converted by middleware that sits inside CORS, so browser
  clients receive the structured error envelope rather than an opaque network
  error.
- The LLM is not called when retrieval returns no chunks; the API returns a
  deterministic "not found in the provided documents" answer.
- Provider failures are translated to stable codes (`LLM_RATE_LIMIT`,
  `LLM_TIMEOUT`, `LLM_PROVIDER_ERROR`, `LLM_NOT_CONFIGURED`). Raw provider
  payloads, secrets, filesystem paths and tracebacks are never returned to
  clients.
- All logs go through `utils/logging_config.py`. A redaction filter masks known
  key prefixes (`sk-`, `gsk_`, `eyJ`, `hf_`). Log lines include request lengths,
  counts, filenames and short doc IDs, but no document contents or API keys.
- The frontend's health check polls the backend every 5 seconds for up to 3
  minutes while Render spins up from a cold start.

## Security

The full policy, threat model and hardening checklist are in
[`SECURITY.md`](SECURITY.md). Key points:

- The backend validates identity and ownership on every protected operation;
  frontend route guards are convenience only.
- Passwords are Argon2-hashed and never returned.
- JWTs are short-lived but stored in `localStorage`, so XSS remains the main
  frontend risk.
- Uploaded documents and model output are untrusted data. The prompt is
  context-only and citations come from metadata, but prompt injection is not a
  solved problem.
- The default `CORS_ALLOW_ORIGINS=["*"]` is for local development. Production
  must use the exact frontend origin.
- There is no rate limiting, account lockout, password reset, email verification
  or account deletion yet. Do not treat this prototype as a hardened
  multi-tenant production service without addressing those gaps.

## Tests

Install the full requirements first, then run:

```powershell
.\.venv\Scripts\python.exe -m pytest -v
```

The suite is designed to run without real Qdrant, Groq or Gemini: it uses an
in-memory Qdrant client, deterministic fake embeddings and a fake chat model.
`pytest.ini` selects `-m "not real_api"` by default, so the opt-in real-provider
test is skipped. To run it, use a real key:

```powershell
$env:RUN_REAL_LLM_TESTS = "1"
.\.venv\Scripts\python.exe -m pytest tests/test_real_llm.py -v -m real_api
Remove-Item Env:RUN_REAL_LLM_TESTS
```

Coverage intent: document upload/list/delete happy paths and validation,
PDF/DOCX/TXT ingestion, safe chunk replacement, subset retrieval, chat
validation, LLM rate-limit/timeout/provider mapping, no-context answers,
hybrid-memory dedupe/budgeting/owner isolation, password hashing, and sanitized
error responses.

The suite overrides JWT auth in `tests/conftest.py`, points the database at a
temporary SQLite file, isolates both Qdrant collections, and replaces memory
extraction and background writes with no-ops. It never calls real providers.

The original milestone scripts and live Qdrant/Gemini smoke checks live in
`tests/manual/` and are excluded from pytest collection. See
[`tests/manual/README.md`](tests/manual/README.md).

## Limitations

- Hybrid memory is best-effort. Background extraction and writes run in one
  in-process thread, so queued work is lost on restart or Render spin-down, and a
  newly extracted memory may not be available on the immediate next turn.
- Memory adds one Groq call for query rewriting when history exists, plus one
  background extraction call. Groq and Gemini free-tier limits still apply.
- There is no HTTP endpoint yet to view or clear stored conversation history or
  long-term memories.
- No rate limiting, account lockout, password reset, email verification or
  account deletion.
- No admin provisioning flow; the admin role must be granted directly in the
  database.
- The JWT is held in browser `localStorage`; XSS can steal it. No HttpOnly
  cookie session or server-side revocation is implemented.
- The SQLite fallback writes to the local container filesystem and is not
  durable on Render. Production must set `DATABASE_URL` to Neon PostgreSQL.
- No schema migrations yet: startup uses `Base.metadata.create_all()`, which
  creates missing tables but does not alter existing ones.
- The Gemini Embedding free tier is limited to 100 embedding requests per minute.
  Large or rapid successive uploads may trigger rate-limit errors.
- Uploads are synchronous, so large PDFs keep the request open while embeddings
  run; the 30-second inbound timeout may need tuning for large files.
- Render free tier spins down after 15 minutes of inactivity; the first request
  after a spin-down incurs a cold start (~1 minute).
- Retrieval is similarity search only: no hybrid keyword search and no reranking.
- Scanned/image-only PDFs need OCR, which is not implemented.
- No malware scanning or sandboxed document parsing; PDF/DOCX parsers process
  untrusted input.
- The default CORS policy is `["*"]`; production must configure an exact
  origin. No application-level CSP or security-header policy is configured.
- The frontend is intentionally framework-free and has no bundler.
- Assistant answers are rendered from Markdown using `marked` + `DOMPurify`
  loaded from a CDN. `marked` is unpinned, neither script has an SRI hash, and
  the no-library fallback inserts raw text via `innerHTML`; treat this as a
  hardening gap.

## Next steps

1. Add history/memory viewer and clear endpoints plus UI controls.
2. Add rate limiting/lockout for auth and chat, plus password reset and email
   verification.
3. Move sessions from browser storage to backend-managed HttpOnly cookies with
   CSRF protection and token revocation.
4. Add database migrations (for example Alembic) before changing the user schema.
5. Repair the API test suite with auth overrides, add coverage reporting and a CI
   workflow.
6. Add hybrid search combining vector similarity with keyword matching, then
   reranking.
7. Add OCR support for scanned/image-only PDFs and sandboxed parsing for
   untrusted files.
8. Add security headers/CSP and an audit log for admin and sensitive operations.
9. Pin or self-host `marked`/`DOMPurify`, add SRI, and make the Markdown
   fallback render plain text instead of raw HTML.

## Engineering decisions

The architecture decision log in [`docs/DECISIONS.md`](docs/DECISIONS.md) records
why the project uses LCEL, Qdrant, Gemini embeddings, content-hash document IDs,
owner-scoped vectors, Neon, JWT auth and a static frontend. Update that file
whenever a decision changes; do not silently drift from the API contract.
