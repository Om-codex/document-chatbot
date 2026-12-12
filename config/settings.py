import os

from pathlib import Path

from pydantic import AliasChoices, Field, SecretStr, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


# -----------------------------------------
# Project Configuration
# -----------------------------------------

BASE_DIR = Path(__file__).resolve().parent.parent


class Settings(BaseSettings):
    """Central application configuration.

    Values come from environment variables or the project-root ``.env`` file.
    Field names are lower-case; pydantic-settings matches them case-insensitively
    (for example ``LOG_LEVEL`` -> ``log_level``).
    """

    model_config = SettingsConfigDict(
        env_file=BASE_DIR / ".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    # -------------------------------------
    # Application
    # -------------------------------------

    app_name: str = "Document Chatbot API"
    app_version: str = "1.0.0"
    log_level: str = "INFO"

    # Warm process-local clients and provider connections in a background
    # thread at startup so the first chat request does not pay the full
    # one-time initialisation cost. Disable in tests.
    warmup_enabled: bool = True

    # JSON list in .env, e.g. CORS_ALLOW_ORIGINS=["http://127.0.0.1:5500"]
    cors_allow_origins: list[str] = ["*"]

    # -------------------------------------
    # LLM Configuration
    # -------------------------------------

    groq_api_key: SecretStr | None = None

    llm_model: str = "openai/gpt-oss-120b"
    llm_temperature: float = 0.0
    llm_max_retries: int = 2
    llm_timeout_seconds: float = 60.0
    llm_max_tokens: int = 4096

    # -------------------------------------
    # Embedding Configuration
    # -------------------------------------

    # Google Gemini Embedding API configuration.
    # Replaces local sentence-transformers inference for low-memory deployment.
    gemini_api_key: SecretStr | None = None
    gemini_embedding_model: str = "gemini-embedding-2"
    embedding_dimensions: int = 768
    embedding_batch_size: int = 100
    embedding_max_retries: int = 6
    embedding_initial_backoff_seconds: float = 3.0

    # Normalize embeddings (L2) after retrieval from the API.
    normalize_embeddings: bool = True

    # -------------------------------------
    # ChromaDB Configuration (kept for rollback)
    # -------------------------------------

    chroma_collection_name: str = "document_collection_v2"
    chroma_persist_directory: Path = BASE_DIR / "data" / "chroma_db"

    # -------------------------------------
    # Qdrant Cloud Configuration
    # -------------------------------------

    qdrant_url: str | None = None
    qdrant_api_key: SecretStr | None = None
    qdrant_collection_name: str = "document_collection_v2_gemini"
    qdrant_distance: str = "Cosine"
    qdrant_upsert_batch_size: int = 100
    qdrant_timeout_seconds: float = 30.0

    # -------------------------------------
    # Hybrid Memory Configuration
    # -------------------------------------

    # Memory is best-effort and fail-open. Set to false to disable both the
    # history prompt and long-term memory retrieval/writes.
    memory_enabled: bool = True

    # When false, the current question is embedded directly instead of being
    # rewritten with recent history. Saves one Groq call per turn.
    memory_query_rewrite_enabled: bool = True

    # Long-term memories live in their own collection. This must never equal
    # qdrant_collection_name, or memory vectors would mix with document chunks.
    memory_collection_name: str = "user_memory_gemini"

    # Recent turns loaded for context and memory extraction.
    memory_window_size: int = 6

    # Long-term memory retrieval depth.
    memory_top_k: int = 10

    # Minimum similarity score for a memory to be considered relevant.
    memory_score_threshold: float = 0.50

    # Token budget shared between recent history and long-term memories.
    memory_token_budget: int = 2000

    # Initial share of the budget reserved for long-term memories.
    memory_long_term_ratio: float = 0.40

    # -------------------------------------
    # Request Timeouts
    # -------------------------------------

    # Inbound timeout applied by RequestTimeoutMiddleware in app.py. This must
    # stay comfortably above the slowest legitimate chat/upload request, and
    # above llm_timeout_seconds so LLM_TIMEOUT can be reported instead of a
    # generic REQUEST_TIMEOUT. Provider-specific timeouts are configured by
    # llm_timeout_seconds and qdrant_timeout_seconds.
    http_request_timeout_seconds: float = 90.0

    # -------------------------------------
    # Text Splitting Configuration
    # -------------------------------------

    chunk_size: int = 1000
    chunk_overlap: int = 200

    # -------------------------------------
    # Document Upload Configuration
    # -------------------------------------

    upload_directory: Path = BASE_DIR / "data" / "uploads"
    max_file_size_bytes: int = 10 * 1024 * 1024
    max_filename_length: int = 200
    upload_read_chunk_size: int = 1024 * 1024

    allowed_extensions: set[str] = {".pdf", ".docx", ".txt"}

    # -------------------------------------
    # Request Validation / Retrieval
    # -------------------------------------

    max_question_length: int = 4000
    max_selected_documents: int = 50
    default_top_k: int = 3
    max_top_k: int = 20

    # -------------------------------------
    # Database Configuration
    # -------------------------------------

    # Use the environment variable if it exists, otherwise fall back to local SQLite for testing
    database_url: str = os.getenv(
        "DATABASE_URL", 
        f"sqlite:///{(BASE_DIR / 'data' / 'users.db').as_posix()}"
    )
    # -------------------------------------
    # JWT Authentication Configuration
    # -------------------------------------

    jwt_secret_key: SecretStr | None = None

    jwt_access_token_expire_minutes: int = 30

    # -------------------------------------
    # Frontend
    # -------------------------------------

    @property
    def frontend_directory(self) -> Path:
        return BASE_DIR / "frontend"


# -----------------------------------------
# Global Settings Instance
# -----------------------------------------

settings = Settings()
