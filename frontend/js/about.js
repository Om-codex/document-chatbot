/**
 * About page interactivity.
 *
 * The architecture diagram is a set of real buttons; selecting one updates a
 * single detail panel. All copy is authored here, so no API or user data is
 * injected into the page.
 */

const DETAILS = {
  client: {
    kicker: "Client",
    title: "Browser UI",
    body: "The sign-in page creates the session; the chatbot page hides itself until /api/auth/me confirms the JWT, then renders the document library, upload progress, conversation and source citations. It uses textContent for anything that came from a file or the API. Memory stays server-side: the browser sends only the question, selected documents and top-k, never a transcript.",
    file: "frontend/chat.html · frontend/js/app.js",
    owns: "Interface state, upload flow, library selection, chat rendering",
    talks: "API client → FastAPI",
  },
  apiclient: {
    kicker: "Client",
    title: "API client",
    body: "A small fetch wrapper with request timeouts and one error type. It attaches Authorization: Bearer &lt;token&gt; to protected calls and normalises the backend's error envelope so the UI never deals with raw fetch semantics.",
    file: "frontend/js/api.js · frontend/js/config.js",
    owns: "HTTP calls, Bearer header, timeouts, error normalisation, mock switch",
    talks: "FastAPI routes",
  },
  auth: {
    kicker: "Identity",
    title: "JWT authentication",
    body: "Registration and login are validated by the backend. A successful login returns a short-lived JWT; the browser keeps it in one session module and the API validates it on every protected request.",
    file: "api/routes/auth.py · auth/token.py · auth/dependencies.py · frontend/js/session.js",
    owns: "Sign-in, token issue/validation, 401 session clearing",
    talks: "User database and every protected route",
  },
  database: {
    kicker: "Identity and memory",
    title: "Neon user and conversation database",
    body: "User records — id, email, Argon2 password hash, role, active flag and created_at — live in SQLAlchemy. The chat_sessions and chat_messages tables store one rolling session per user, with each finished turn inserted atomically. Deployment uses Neon PostgreSQL via psycopg v3 (postgresql+psycopg://); SQLite remains a local fallback.",
    file: "database/connection.py · database/init_db.py · database/models.py · database/chat_history.py",
    owns: "User persistence, recent-turn storage and startup table creation",
    talks: "Auth services, memory context and the background extractor",
  },
  routes: {
    kicker: "Transport",
    title: "FastAPI routes",
    body: "Four route groups: auth, chat, documents and health. Routes stay thin — they validate input, resolve the current user, call a service, and map typed exceptions to the shared error envelope.",
    file: "api/routes/auth.py · chat.py · documents.py · health.py",
    owns: "HTTP endpoints, status codes, error mapping",
    talks: "Auth dependencies, services and Pydantic schemas",
  },
  schemas: {
    kicker: "Transport",
    title: "Pydantic schemas",
    body: "Request and response models enforce question length, top-k bounds, document-ID format and the shape of every response. FastAPI uses them for validation and documentation.",
    file: "api/schemas/chat.py · documents.py · health.py",
    owns: "Input validation and response contracts",
    talks: "Routes and services",
  },
  services: {
    kicker: "Application",
    title: "Services",
    body: "The document service streams and validates uploads, lists the library and deletes documents. The chat service validates document selection, assembles history and memory context, builds the retriever, runs the chain, persists the turn and translates failures.",
    file: "services/document_service.py · services/chat_service.py",
    owns: "Use-case orchestration, cleanup, memory context, retrieval setup and turn persistence",
    talks: "Memory, ingestion, vector store, chain and generation",
  },
  "memory-context": {
    kicker: "Memory",
    title: "Hybrid memory context",
    body: "Before generation, the chat service loads recent turns from chat_sessions/chat_messages and searches the separate user_memory_gemini collection for relevant preferences. When history exists, a small Groq rewrite turns the question into a standalone memory-search query. Duplicates already in the conversation are skipped, and a shared token budget trims older turns and lower-ranked memories. History and memories are prompt context only, never document evidence.",
    file: "memory/context.py · memory/query_rewriter.py · memory/dedup.py",
    owns: "Short-term history load, long-term memory search, dedupe and token budgeting",
    talks: "Prompt, conversation database and memory collection",
  },
  "chat-history": {
    kicker: "Memory",
    title: "Conversation history",
    body: "chat_sessions and chat_messages keep one rolling session per user (user:{id}). A finished turn is inserted atomically as one human and one AI row before background extraction runs. The API schema is unchanged: the browser never sends a transcript, and persistence failures are logged without failing the chat.",
    file: "database/models.py · database/chat_history.py",
    owns: "Owner-scoped recent-turn storage",
    talks: "Chat service, memory context and background extractor",
  },
  "memory-store": {
    kicker: "Memory",
    title: "Long-term memory collection",
    body: "Durable facts, preferences, goals and constraints live in user_memory_gemini, a Qdrant collection completely separate from the document collection — the store raises if the two collection names match. Every read, write and delete filters metadata.user_id, and deterministic UUIDs deduplicate by memory key.",
    file: "memory/qdrant_memory.py · memory/dedup.py · memory/schemas.py",
    owns: "Owner-scoped memory upsert, similarity search and deletion",
    talks: "Memory context and background extractor",
  },
  "memory-extract": {
    kicker: "Memory",
    title: "Background memory extractor",
    body: "After a turn is saved, a single background thread asks Groq for durable user memories, embeds them with Gemini, deduplicates them by memory key and upserts them into the memory collection. It is best-effort: failures are logged and never affect the answer. Jobs are in-process, so queued work is lost on restart and a new memory may not appear on the immediate next turn.",
    file: "memory/extractor.py · memory/background.py · memory/dedup.py",
    owns: "Best-effort extraction, embedding and write-back",
    talks: "Groq, Gemini and the memory collection",
  },
  loaders: {
    kicker: "Ingestion",
    title: "Document loaders",
    body: "PyPDFLoader, Docx2txtLoader and TextLoader turn a file into LangChain Document objects. Loader metadata such as page numbers is preserved for later citations.",
    file: "ingestion/loaders.py · ingestion/pipeline.py",
    owns: "Format detection and text extraction",
    talks: "Splitter",
  },
  splitter: {
    kicker: "Ingestion",
    title: "Recursive splitter",
    body: "Splits page text into chunks of at most 1,000 characters with 200 characters of overlap, preferring paragraph and line boundaries before hard cuts.",
    file: "ingestion/text_splitter.py",
    owns: "Chunk boundaries and overlap",
    talks: "Pipeline metadata step, then embeddings",
  },
  embeddings: {
    kicker: "Ingestion and query",
    title: "Gemini Embedding API",
    body: "Calls Google Gemini Embedding API (<code>gemini-embedding-2</code>) to produce 768-dimensional vectors. Each chunk text is embedded on ingestion; each question is embedded at query time.",
    file: "embeddings/gemini_embedding.py",
    owns: "768-dim vectors for text chunks and queries",
    talks: "Qdrant Cloud and the retriever",
  },
  qdrant: {
    kicker: "Storage",
    title: "Qdrant Cloud",
    body: "Stores vectors, chunk text and metadata in document_collection_v2_gemini. Payload indexes on metadata.user_id and metadata.doc_id support per-user filtering; replacement upserts new chunk IDs first, then prunes stale ones.",
    file: "vectorstore/qdrant_store.py",
    owns: "Upsert, list, count, delete and per-user similarity search",
    talks: "Retriever and document service",
  },
  retriever: {
    kicker: "Retrieval",
    title: "Retriever",
    body: "Creates a similarity retriever with a configurable k. It always filters on metadata.user_id and can additionally filter on the document IDs the user selected, so another account's chunks are never returned.",
    file: "retrieval/retriever.py",
    owns: "Top-k selection, owner scoping and document scoping",
    talks: "Prompt chain",
  },
  prompt: {
    kicker: "Generation",
    title: "Prompt and LCEL chain",
    body: "The system prompt restricts factual answers to the retrieved document context, adds {history} and {memories} as context only, and tells the model to treat both as data rather than instructions. The human message carries the question. The chain formats documents, calls the model, parses text, and returns a fixed message when document retrieval is empty — memory never substitutes for missing evidence.",
    file: "chains/prompt_template.py · chains/qa_chain.py",
    owns: "Grounding rules, context formatting, memory sections and the no-context branch",
    talks: "Hybrid memory context and Groq LLM",
  },
  llm: {
    kicker: "Generation",
    title: "Groq LLM",
    body: "A cached ChatGroq client using openai/gpt-oss-120b at temperature 0, with a 4,096-token output limit and SDK-level retries. Provider errors are translated into typed exceptions.",
    file: "generation/llm.py · generation/exceptions.py",
    owns: "Model configuration and provider error translation",
    talks: "Chain, then the chat service",
  },
  response: {
    kicker: "Response",
    title: "Cited response",
    body: "The response carries the question, answer, retrieved chunk count and each chunk with its content and metadata, including the owning user_id. retrieved_chunks comes only from the document collection; history and long-term memories are never added as sources. The UI renders the chunks as an expandable sources section.",
    file: "api/schemas/chat.py · frontend/js/app.js",
    owns: "Answer payload and document-only source presentation",
    talks: "Browser",
  },
  uploads: {
    kicker: "Storage",
    title: "Temporary uploads",
    body: "Each upload is streamed into its own temporary directory and removed after ingestion. The durable record is the chunk text and metadata in Qdrant, not the original file.",
    file: "data/uploads/ · services/document_service.py",
    owns: "Bounded temporary storage and cleanup",
    talks: "Ingestion pipeline",
  },
  settings: {
    kicker: "Configuration",
    title: "Settings",
    body: "One settings object reads environment variables and .env: model names, chunk sizes, upload limits, top-k bounds, paths, log level, DATABASE_URL, the JWT secret and the memory settings (enable flag, collection name, window size, top-k, score threshold, token budget and long-term ratio). MEMORY_ENABLED=false restores single-turn behaviour without a code change.",
    file: "config/settings.py · .env.example",
    owns: "All configurable values and defaults",
    talks: "Every backend module",
  },
};

const detail = document.getElementById("arch-detail");
const nodes = Array.prototype.slice.call(
  document.querySelectorAll("[data-node]")
);

function renderDetail(key) {
  const item = DETAILS[key];
  if (!detail || !item) return;

  detail.innerHTML =
    `<p class="arch-detail__kicker">${item.kicker}</p>` +
    `<h3>${item.title}</h3>` +
    `<p>${item.body}</p>` +
    `<dl>` +
    `<dt>File</dt><dd><code>${item.file}</code></dd>` +
    `<dt>Owns</dt><dd>${item.owns}</dd>` +
    `<dt>Talks to</dt><dd>${item.talks}</dd>` +
    `</dl>`;
}

function selectNode(node) {
  nodes.forEach(function (candidate) {
    candidate.setAttribute(
      "aria-pressed",
      candidate === node ? "true" : "false"
    );
  });
  renderDetail(node.dataset.node);
}

nodes.forEach(function (node) {
  node.addEventListener("click", function () {
    selectNode(node);
  });
});

/* ----------------------------------------------------- open the first decision */

const firstDecision = document.querySelector(".decision");
if (firstDecision) firstDecision.open = true;

/* --------------------------------------------- optional deep-link to a section */

if (window.location.hash) {
  const target = document.getElementById(window.location.hash.slice(1));
  if (target) {
    window.setTimeout(function () {
      target.scrollIntoView({ behavior: "smooth", block: "start" });
    }, 60);
  }
}
