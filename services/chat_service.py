import logging
import time

from chains.qa_chain import get_qa_chain
from config.settings import settings
from database.chat_history import PostgresChatMessageHistory
from generation.exceptions import (
    LLMError,
    LLMProviderError,
    is_llm_exception,
    translate_llm_error,
)
from memory.background import submit_memory_task
from memory.context import (
    build_context,
    format_history,
    load_recent_messages,
    load_recent_rows,
    session_id_for,
)
from services.exceptions import (
    ChatValidationError,
    InvalidDocumentSelectionError,
    NoDocumentsError,
    RetrievalError,
)
from utils.validation import is_valid_doc_id
from vectorstore.qdrant_store import get_all_documents

logger = logging.getLogger(__name__)


def _normalize_doc_ids(doc_ids: list[str] | None) -> list[str] | None:
    """Validate and normalize the optional document selection.

    ``None`` and ``[]`` both mean "search all documents" to preserve the
    existing API behaviour.  Individual IDs must be well-formed SHA-256 hashes.
    """

    if not doc_ids:
        return None

    cleaned: list[str] = []

    for doc_id in doc_ids:
        if not isinstance(doc_id, str):
            raise ChatValidationError("Document IDs must be strings.")

        doc_id = doc_id.strip()

        if not doc_id:
            raise ChatValidationError("Document IDs cannot contain empty values.")

        if not is_valid_doc_id(doc_id):
            raise ChatValidationError(
                "Document IDs must be 64-character lowercase SHA-256 hex strings."
            )

        cleaned.append(doc_id)

    if len(cleaned) != len(set(cleaned)):
        raise ChatValidationError("Duplicate document IDs are not allowed.")

    if len(cleaned) > settings.max_selected_documents:
        raise ChatValidationError(
            f"At most {settings.max_selected_documents} document IDs can be selected."
        )

    return cleaned


ALLOWED_REASONING_EFFORTS = frozenset({"low", "medium", "high"})


def _normalize_reasoning_effort(value: str | None) -> str | None:
    """Validate the optional Groq reasoning-effort hint.

    The API schema already restricts this, but the service can be called
    directly, so defend the boundary here as well.
    """

    if value is None:
        return None

    if not isinstance(value, str):
        raise ChatValidationError("reasoning_effort must be a string.")

    cleaned = value.strip().lower()

    if not cleaned:
        return None

    if cleaned not in ALLOWED_REASONING_EFFORTS:
        raise ChatValidationError(
            "reasoning_effort must be one of: low, medium, high."
        )

    return cleaned


def _ensure_documents_available(user_id: int, doc_ids: list[str] | None) -> None:
    """Fail early with a clear error instead of asking the LLM about nothing."""

    try:
        documents = get_all_documents(user_id)
    except Exception as exc:
        raise RetrievalError("The document index could not be read.") from exc

    if not documents:
        raise NoDocumentsError("No documents are indexed yet. Upload a document first.")

    if doc_ids is None:
        return

    indexed_ids = {document["doc_id"] for document in documents}
    missing = [doc_id for doc_id in doc_ids if doc_id not in indexed_ids]

    if missing:
        raise InvalidDocumentSelectionError(
            "One or more selected documents no longer exist. Refresh the library."
        )


def _persist_turn_and_schedule_memory(
    *,
    question: str,
    answer: str,
    user_id: int,
    session_id: str,
) -> None:
    """Save a turn and queue background memory extraction.

    Memory is best-effort: persistence or scheduling failures must never fail
    the chat response.
    """

    try:
        history = PostgresChatMessageHistory(session_id, str(user_id))
        history.add_turn(question=question, answer=answer)

        recent_rows = load_recent_rows(
            session_id,
            limit=settings.memory_window_size,
        )
        recent_messages = load_recent_messages(
            session_id,
            window_size=settings.memory_window_size,
        )

        submit_memory_task(
            messages=recent_messages,
            user_id=str(user_id),
            session_id=session_id,
            source_message_ids=[row.id for row in recent_rows],
        )

    except Exception as exc:
        logger.warning(
            "Could not persist the conversation turn or schedule memory: %s",
            type(exc).__name__,
        )


def chat_with_documents(
    question: str,
    user_id: int,
    doc_ids: list[str] | None,
    k: int,
    reasoning_effort: str | None = None,
) -> dict:
    """Run retrieval + generation and return the answer with source chunks."""

    question = question.strip()

    if not question:
        raise ChatValidationError("Question cannot be empty.")

    if len(question) > settings.max_question_length:
        raise ChatValidationError(
            f"Question must be at most {settings.max_question_length} characters."
        )

    if k < 1 or k > settings.max_top_k:
        raise ChatValidationError(f"k must be between 1 and {settings.max_top_k}.")

    normalized_doc_ids = _normalize_doc_ids(doc_ids)
    normalized_reasoning_effort = _normalize_reasoning_effort(reasoning_effort)

    logger.info(
        "Chat request started: question_length=%d k=%d selected_documents=%s "
        "reasoning_effort=%s",
        len(question),
        k,
        len(normalized_doc_ids) if normalized_doc_ids else "all",
        normalized_reasoning_effort or "default",
    )

    _ensure_documents_available_started = time.perf_counter()
    _ensure_documents_available(user_id, normalized_doc_ids)
    logger.info(
        "Chat timing: document check %d ms",
        round((time.perf_counter() - _ensure_documents_available_started) * 1000),
    )

    session_id = session_id_for(user_id) if settings.memory_enabled else None
    history_text = "(none)"
    memories_text = "(none)"

    if session_id is not None:
        memory_started = time.perf_counter()
        try:
            memory_context = build_context(
                question,
                user_id,
                session_id=session_id,
            )
            history_text = format_history(memory_context.history) or "(none)"
            memories_text = memory_context.memories_text or "(none)"
        except Exception as exc:
            logger.warning(
                "Memory context unavailable; continuing without it: %s",
                type(exc).__name__,
            )
        logger.info(
            "Chat timing: memory context %d ms",
            round((time.perf_counter() - memory_started) * 1000),
        )

    chain_started = time.perf_counter()
    try:
        qa_chain = get_qa_chain(
            doc_ids=normalized_doc_ids,
            k=k,
            user_id=user_id,
            history_text=history_text,
            memories_text=memories_text,
            reasoning_effort=normalized_reasoning_effort,
        )
    except LLMError:
        raise
    except Exception as exc:
        logger.exception("Failed to build the QA chain.")
        raise RetrievalError("The retrieval pipeline could not be initialized.") from exc
    logger.info(
        "Chat timing: chain build %d ms",
        round((time.perf_counter() - chain_started) * 1000),
    )

    invoke_started = time.perf_counter()
    try:
        result = qa_chain.invoke(question)
    except LLMError:
        raise
    except Exception as exc:
        if is_llm_exception(exc):
            raise translate_llm_error(exc) from exc

        logger.exception("Retrieval or generation failed.")
        raise RetrievalError("The documents could not be searched.") from exc
    logger.info(
        "Chat timing: retrieval + generation %d ms",
        round((time.perf_counter() - invoke_started) * 1000),
    )

    answer = result.get("answer")

    if not isinstance(answer, str) or not answer.strip():
        raise LLMProviderError("The language model returned an empty answer.")

    retrieved_chunks: list[dict] = []

    for document in result.get("sources", []):
        metadata = document.metadata or {}
        doc_id = metadata.get("doc_id")
        chunk_index = metadata.get("chunk_index")

        # Metadata is written by the ingestion pipeline; skip anything that
        # cannot satisfy the response schema instead of failing the whole chat.
        if not doc_id or chunk_index is None:
            logger.warning("Skipping retrieved chunk with incomplete metadata.")
            continue

        page = metadata.get("page")

        retrieved_chunks.append(
            {
                "chunk_id": f"{doc_id}_{chunk_index}",
                "content": document.page_content,
                "metadata": {
                    "user_id": user_id,
                    "doc_id": doc_id,
                    "filename": metadata.get("filename") or "Unknown",
                    "chunk_index": int(chunk_index),
                    "page": page,
                    "page_number": page + 1 if isinstance(page, int) else None,
                    "page_label": metadata.get("page_label"),
                    "total_pages": metadata.get("total_pages"),
                },
            }
        )

    if session_id is not None:
        _persist_turn_and_schedule_memory(
            question=question,
            answer=answer,
            user_id=user_id,
            session_id=session_id,
        )

    logger.info(
        "Chat request completed: retrieved_chunks=%d answer_length=%d",
        len(retrieved_chunks),
        len(answer),
    )

    return {
        "question": question,
        "answer": answer,
        "total_chunks_retrieved": len(retrieved_chunks),
        "retrieved_chunks": retrieved_chunks,
    }
