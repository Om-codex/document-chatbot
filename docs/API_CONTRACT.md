# API Contract — Document Chatbot

Source of truth for the FastAPI backend and the static frontend.
Backend base URL: `http://127.0.0.1:8000`. All API routes live under `/api`; the
frontend is served from `/app` by the same process.

- Content type: JSON for everything except upload (`multipart/form-data`).
- The browser never receives provider API keys; all model calls are server-side.
- Field names are snake_case everywhere.
- Document IDs are 64-character lowercase SHA-256 hex strings.

## Authentication

`POST /api/auth/register`, `POST /api/auth/login` and `GET /api/health` are
public. Every `/api/documents/*` and `/api/chat/` route requires:

```http
Authorization: Bearer <access_token>
```

Registration accepts only `email` and `password`; the backend assigns
`role: "editor"`. Password length is 8–128 characters with no complexity rules,
and emails are trimmed/lowercased by the backend.

```http
POST /api/auth/register
{ "email": "user@example.com", "password": "SecurePassword123!" }

-> 201 { "id": 1, "email": "user@example.com", "role": "editor", "is_active": true }
-> 409 { "detail": "Email is already registered." }
```

```http
POST /api/auth/login
{ "email": "user@example.com", "password": "SecurePassword123!" }

-> 200 {
     "message": "Login successfull",
     "access_token": "<JWT>",
     "token_type": "bearer",
     "user": { "id": 1, "email": "user@example.com", "role": "editor", "is_active": true }
   }
-> 401 { "detail": "Invalid Email or Password!" }
```

```http
GET /api/auth/me
Authorization: Bearer <access_token>

-> 200 { "id": 1, "email": "user@example.com", "role": "editor", "is_active": true }
-> 401 { "detail": "Invalid or expired token" }
```

There is no logout endpoint: the frontend discards its stored token. `403`
means the authenticated user lacks permission; the frontend shows an
access-denied message and keeps the session. `401` clears the session and
redirects to `/app/login.html`.

The browser keeps the JWT and public user fields in `localStorage` under
`document-chatbot.session`, centralised in `frontend/js/session.js`. Tokens are
never logged or placed in URLs. This is an XSS trade-off, not a cookie-grade
security boundary; backend route checks remain authoritative.

---

## 1. Error envelope

Every error written by application code uses:

```json
{
  "detail": {
    "code": "INVALID_FILE_TYPE",
    "message": "Unsupported file format. Upload PDF, DOCX, or TXT.",
    "details": null
  }
}
```

`details` is optional. FastAPI request-validation failures are normalized by a
global handler to:

```json
{
  "detail": {
    "code": "VALIDATION_ERROR",
    "message": "The request body or parameters are invalid.",
    "details": [{ "loc": ["body", "question"], "msg": "...", "type": "..." }]
  }
}
```

| HTTP | `code` | Meaning |
|---|---|---|
| 400 | `INVALID_REQUEST` | Generic bad input |
| 400 | `NO_DOCUMENTS` | Collection is empty; ingest something first |
| 400 | `INVALID_DOCUMENT_SELECTION` | One or more selected `doc_ids` are no longer indexed |
| 400 | `INVALID_DOCUMENT_ID` | Malformed `doc_id` |
| 401 | — | Missing, invalid or expired Bearer token (also invalid login) |
| 403 | — | Authenticated but not permitted; do not log out |
| 404 | `DOCUMENT_NOT_FOUND` | Unknown `doc_id` |
| 409 | — | Duplicate email on registration |
| 413 | `FILE_TOO_LARGE` | Per-file limit exceeded |
| 415 | `INVALID_FILE_TYPE` | Extension or signature not allowed |
| 422 | `EMPTY_DOCUMENT` | Empty or text-less file |
| 422 | `MALFORMED_DOCUMENT` | File could not be parsed / signature mismatch |
| 422 | `VALIDATION_ERROR` | Pydantic request validation |
| 429 | `LLM_RATE_LIMIT` | Groq rate limit; includes `Retry-After` and `details.retry_after` |
| 500 | `DELETION_ERROR` | Vector or file deletion failed unexpectedly |
| 500 | `CHAT_ERROR` | Unexpected chat-service failure |
| 500 | `INTERNAL_ERROR` | Unexpected failure (never leaks stack traces/keys) |
| 502 | `LLM_PROVIDER_ERROR` | Groq returned an error |
| 503 | `STORAGE_ERROR` | Vector store write/read failure |
| 503 | `RETRIEVAL_ERROR` | Retrieval pipeline failure |
| 503 | `LLM_NOT_CONFIGURED` | Missing `GROQ_API_KEY` |
| 504 | `LLM_TIMEOUT` | Model call exceeded `LLM_TIMEOUT_SECONDS` |
| 504 | `REQUEST_TIMEOUT` | Inbound request exceeded `HTTP_REQUEST_TIMEOUT_SECONDS` |

Uploads are **per-request**: one file per request. The frontend uploads multiple
files sequentially and reports failures per file.

---

## 2. `GET /api/health`

Public, cheap readiness check; does not load the embedding model or call the LLM.
It only verifies that the Qdrant collection is reachable (`status` is `ok` or
`degraded`). It is deliberately unauthenticated so the frontend can poll it
before login and monitoring services can check liveness. Document counts are
per-user and are returned by the authenticated `GET /api/documents/` response
as `total_documents`.

```json
{
  "status": "ok",
  "app_name": "Document Chatbot API",
  "app_version": "1.0.0",
  "llm_model": "openai/gpt-oss-120b",
  "embedding_model": "gemini-embedding-2",
  "collection": "document_collection_v2_gemini"
}
```

`status` is `"ok"` or `"degraded"` (vector store could not be read). The endpoint
still returns `200` when degraded and never exposes a document count.

---

## 3. `GET /api/documents/`

```json
{
  "total_documents": 1,
  "documents": [
    {
      "doc_id": "6f1c...64 hex chars...",
      "filename": "lecture-01.pdf",
      "total_pages": 12,
      "total_chunks": 42
    }
  ]
}
```

- `total_pages` is `null` for TXT and DOCX.
- `total_chunks` is the number of vectors currently stored for the document.
- `doc_id` is the SHA-256 of the original file bytes (content-addressed).

---

## 4. `POST /api/documents/upload`

`multipart/form-data`, field name **`file`** (one file per request).

Limits: 10 MB per file (`MAX_FILE_SIZE_BYTES`).
Allowed extensions: `.pdf`, `.txt`, `.docx` (case-insensitive); the signature is
validated before ingestion and filenames are sanitized.

Response `200`:

```json
{
  "message": "Document uploaded and indexed successfully.",
  "filename": "lecture-01.pdf",
  "doc_id": "6f1c...64 hex chars...",
  "total_chunks": 42,
  "file_size_bytes": 1048576
}
```

Rules:

- Ingestion is synchronous: the response returns after chunks are embedded and
  stored.
- Re-uploading identical bytes is idempotent: new chunks are upserted first and
  stale chunk IDs are removed afterwards, so a failure cannot delete the previous
  working version.
- A failed brand-new upload cleans up its partial vectors and UUID directory.

---

## 5. `DELETE /api/documents/{doc_id}`

`doc_id` must match `^[a-f0-9]{64}$`.

Deletes vectors first, then any stored files whose content hash matches. If file
deletion fails after vectors are gone, the endpoint still returns `200` and lists
the problem in `warnings`.

```json
{
  "message": "Document deleted successfully.",
  "doc_id": "6f1c...",
  "filename": "lecture-01.pdf",
  "deleted_files": 1,
  "vectors_deleted": true,
  "warnings": []
}
```

- `404 DOCUMENT_NOT_FOUND` if the document is not indexed.
- The UI treats a 404 on delete as "already gone".

---

## 6. `POST /api/chat/`

JSON body:

```json
{
  "question": "What does chapter 3 say about caching?",
  "doc_ids": null,
  "k": 3,
  "reasoning_effort": "medium"
}
```

| Field | Rules |
|---|---|
| `question` | 1–4,000 characters, trimmed, required |
| `doc_ids` | `null`/omitted = search **all** documents. A non-empty array of 64-char IDs = search only those. `[]` is treated as "all" for backward compatibility |
| `k` | optional, 1–20; defaults to `DEFAULT_TOP_K` (3) |
| `reasoning_effort` | optional; one of `"low"`, `"medium"`, `"high"`, or `null`/omitted for the model default. Only applied when the configured model is a gpt-oss model |

Conversation history and long-term memory are **server-side**. The request body
is unchanged apart from the optional `reasoning_effort` hint: callers do not
send history, memories or a session ID. The server
uses the authenticated user's ID, loads recent turns plus relevant long-term
memories, and persists the finished turn. Memory is best-effort: a memory
failure never fails the request.

Response `200`:

```json
{
  "question": "What does chapter 3 say about caching?",
  "answer": "Chapter 3 describes a write-through cache ... [1]",
  "total_chunks_retrieved": 2,
  "retrieved_chunks": [
    {
      "chunk_id": "6f1c..._18",
      "content": "A write-through cache writes to the cache and the backing store.",
      "metadata": {
        "user_id": 1,
        "doc_id": "6f1c...",
        "filename": "lecture-01.pdf",
        "chunk_index": 18,
        "page": 6,
        "page_number": 7,
        "page_label": null,
        "total_pages": 12
      }
    }
  ]
}
```

- `retrieved_chunks` may be empty. The LLM is then skipped and `answer` is the
  deterministic no-context message.
- `retrieved_chunks` always comes from the user's **document** collection.
  Conversation history and long-term memories are prompt context only; they are
  never returned as sources or treated as document evidence.
- Memory reads and writes are fail-open: if memory retrieval or persistence
  fails, the document answer is still returned.
- `page` is zero-based (loader metadata); `page_number` is one-based for display.
- `metadata.user_id` is the authenticated owner. Upload, list, delete and
  retrieval all filter on it, so a guessed `doc_id` cannot cross accounts.
- `429` responses include `Retry-After` and `detail.details.retry_after`.
- Raw provider error bodies are never forwarded.

---

## 7. Frontend mapping

| UI action | Request |
|---|---|
| Sign in | `POST /api/auth/login`; store the returned session |
| Load dashboard | `GET /api/auth/me`, then `GET /api/health` + `GET /api/documents/` |
| Drop / choose files | `POST /api/documents/upload` once per file, field `file` |
| Paste text → Save | Build a `.txt` `File` and upload it through the same endpoint |
| Trash icon | `DELETE /api/documents/{doc_id}` |
| "All documents" scope | `POST /api/chat/` with `doc_ids: null` |
| Specific selection | `POST /api/chat/` with `doc_ids: [...]` |
| Sources selector | `POST /api/chat/` with `k: 1..20` |

Every request except `/api/health`, registration and login carries
`Authorization: Bearer <access_token>`. Uploads send `multipart/form-data` and
leave `Content-Type` unset so the browser supplies the boundary.

The UI uses the real API by default. Append `?mock=1` to use
`frontend/js/mock.js` without a backend; `?apiBase=http://127.0.0.1:8000` points a
cross-origin UI at the API.

---

## 8. Mock adapter behavior

- Auth is mocked too: any well-formed email and 8–128 character password signs
  in; the mock token is stored only in the browser session and no password is kept.
- Seeds two documents: `lecture-notes.pdf` (12 chunks, 4 pages) and
  `getting-started.txt` (5 chunks).
- Upload accepts `.pdf`, `.txt`, `.docx`; a filename containing `fail` produces an
  upload error to demo per-file failures.
- A question containing `rate limit` returns `429 LLM_RATE_LIMIT` with
  `retry_after: 5`.
- Any other question returns a canned grounded answer and mock retrieved chunks.
- Latency is simulated (~600 ms) so loading states are visible.

---

## 9. Curl examples (PowerShell)

```powershell
Invoke-RestMethod http://127.0.0.1:8000/api/health

# Log in once; the token is kept in a variable, not printed.
$env:ACCESS_TOKEN = (
  Invoke-RestMethod -Method Post http://127.0.0.1:8000/api/auth/login `
    -ContentType 'application/json' `
    -Body '{"email":"user@example.com","password":"your-password"}'
).access_token

$authHeaders = @{ Authorization = "Bearer $env:ACCESS_TOKEN" }

Invoke-RestMethod http://127.0.0.1:8000/api/auth/me -Headers $authHeaders
Invoke-RestMethod http://127.0.0.1:8000/api/documents/ -Headers $authHeaders

# Do not set Content-Type: curl.exe supplies the multipart boundary.
curl.exe -X POST http://127.0.0.1:8000/api/documents/upload `
  -H "Authorization: Bearer $env:ACCESS_TOKEN" `
  -F "file=@C:\path\lecture.pdf"

Invoke-RestMethod -Method Post http://127.0.0.1:8000/api/chat/ `
  -Headers $authHeaders `
  -ContentType 'application/json' `
  -Body '{"question":"What is the main topic?","doc_ids":null,"k":3,"reasoning_effort":null}'

Invoke-RestMethod -Method Delete `
  http://127.0.0.1:8000/api/documents/<64-hex-doc-id> -Headers $authHeaders
```

---

## 10. Serving the frontend

Same origin by default:

```python
app.mount("/app", StaticFiles(directory="frontend", html=True), name="frontend")
```

The mount is declared **after** all `/api` routes and the root endpoint because
Starlette matches routes in declaration order. The live frontend is served from
Cloudflare Workers, so production allow-lists that origin in
`CORS_ALLOW_ORIGINS`. CORS is configured outside the unhandled-error middleware so
structured `500` responses still reach cross-origin clients.
