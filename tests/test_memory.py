"""Hybrid memory tests: dedupe, budgeting, owner isolation and chat wiring."""

import pytest
from langchain_core.messages import AIMessage, HumanMessage

from memory import context as memory_context
from memory import qdrant_memory as memory_qdrant
from memory.dedup import DedupDecision, IndexedMemory, decide_memory, make_memory_id
from memory.schemas import MemoryCandidate, StoredMemory
from services import chat_service


def _chat(client, **body):
    return client.post("/api/chat/", json=body)


def _candidate(
    content: str = "User prefers Python.",
    memory_key: str = "preferred_language",
) -> MemoryCandidate:
    return MemoryCandidate(
        content=content,
        memory_type="preference",
        importance=3,
        memory_key=memory_key,
    )


def _indexed(
    candidate: MemoryCandidate,
    vector: list[float],
    user_id: str = "1",
) -> IndexedMemory:
    return IndexedMemory(
        memory=StoredMemory(
            **candidate.model_dump(),
            memory_id=make_memory_id(user_id, candidate.memory_key),
            user_id=user_id,
            session_id=f"user:{user_id}",
            source_message_ids=[1],
        ),
        vector=vector,
    )


def test_dedup_skips_near_identical_memory():
    candidate = _candidate()
    existing = [_indexed(candidate, [1.0, 0.0])]

    result = decide_memory(
        candidate,
        user_id="1",
        session_id="user:1",
        source_message_ids=[2],
        candidate_vector=[1.0, 0.0],
        existing=existing,
    )

    assert result.decision == DedupDecision.SKIP_DUPLICATE
    assert result.memory is None


def test_dedup_supersedes_changed_memory_with_same_key():
    candidate = _candidate("User prefers Rust.")
    previous = _candidate("User prefers Python.")
    existing = [_indexed(previous, [1.0, 0.0])]

    result = decide_memory(
        candidate,
        user_id="1",
        session_id="user:1",
        source_message_ids=[2],
        candidate_vector=[0.0, 1.0],
        existing=existing,
    )

    assert result.decision == DedupDecision.SUPERSEDE
    assert result.memory is not None
    assert result.memory.memory_key == "preferred_language"


def test_dedup_inserts_new_memory_key():
    candidate = _candidate("User is learning Spanish.", "learning_language")
    existing = [_indexed(_candidate(), [1.0, 0.0])]

    result = decide_memory(
        candidate,
        user_id="1",
        session_id="user:1",
        source_message_ids=[2],
        candidate_vector=[0.0, 1.0],
        existing=existing,
    )

    assert result.decision == DedupDecision.INSERT
    assert result.memory is not None


def test_token_budget_trims_history_and_memories():
    history = [
        HumanMessage(content="old question " * 100),
        AIMessage(content="old answer " * 100),
    ]
    memories = [
        StoredMemory(
            content="User prefers very detailed answers. " * 12,
            memory_type="preference",
            importance=4,
            memory_key="answer_style",
            memory_id=make_memory_id("1", "answer_style"),
            user_id="1",
            session_id="user:1",
        ),
        StoredMemory(
            content="User is learning about distributed systems. " * 11,
            memory_type="goal",
            importance=3,
            memory_key="learning_goal",
            memory_id=make_memory_id("1", "learning_goal"),
            user_id="1",
            session_id="user:1",
        ),
    ]

    trimmed_history, trimmed_memories, total = memory_context.apply_token_budget(
        history,
        memories,
        question="What is caching?",
        token_budget=80,
    )

    assert total <= 80
    assert len(trimmed_history) < len(history)
    assert len(trimmed_memories) < len(memories)


def test_memory_search_is_owner_scoped(isolated_storage):
    vector = [1.0] + [0.0] * (memory_qdrant.VECTOR_SIZE - 1)

    stored = StoredMemory(
        content="User likes tea.",
        memory_type="preference",
        importance=3,
        memory_key="favourite_drink",
        memory_id=make_memory_id("1", "favourite_drink"),
        user_id="1",
        session_id="user:1",
        source_message_ids=[1],
    )

    memory_qdrant.upsert_memories(
        memory_qdrant.get_qdrant_client(),
        [(stored, vector)],
    )

    own_hits = memory_qdrant.search_memories(
        vector, "1", k=5, score_threshold=0.0
    )
    other_hits = memory_qdrant.search_memories(
        vector, "2", k=5, score_threshold=0.0
    )

    assert len(own_hits) == 1
    assert other_hits == []


def test_memory_collection_must_differ_from_documents(monkeypatch):
    from config.settings import settings

    monkeypatch.setattr(
        memory_qdrant,
        "COLLECTION_NAME",
        settings.qdrant_collection_name,
    )

    with pytest.raises(RuntimeError):
        memory_qdrant._assert_separate_collection()


def test_chat_sources_are_document_only(client, indexed_txt, monkeypatch):
    memory = StoredMemory(
        content="User prefers answers about caching.",
        memory_type="preference",
        importance=4,
        memory_key="topic_focus",
        memory_id=make_memory_id("1", "topic_focus"),
        user_id="1",
        session_id="user:1",
    )

    monkeypatch.setattr(
        memory_context,
        "search_memories",
        lambda *args, **kwargs: [
            memory_qdrant.MemorySearchResult(memory=memory, score=0.99)
        ],
    )

    response = _chat(client, question="What does the document say about caching?")

    assert response.status_code == 200, response.text
    chunks = response.json()["retrieved_chunks"]

    assert chunks
    assert all(
        chunk["metadata"]["doc_id"] == indexed_txt["doc_id"]
        for chunk in chunks
    )
    assert all(memory.content not in chunk["content"] for chunk in chunks)


def test_remember_turn_stores_extracted_memory(isolated_storage, monkeypatch):
    candidate = MemoryCandidate(
        content="User prefers concise answers.",
        memory_type="preference",
        importance=4,
        memory_key="answer_style",
    )

    monkeypatch.setattr(
        "memory.context.extract_memories",
        lambda messages: [candidate],
    )

    decisions = memory_context.remember_turn(
        [
            HumanMessage(content="Please keep answers concise."),
            AIMessage(content="Sure."),
        ],
        user_id=42,
        session_id="user:42",
        source_message_ids=[7, 8],
    )

    stored = memory_qdrant.get_existing_memories("42")

    assert len(decisions) == 1
    assert len(stored) == 1
    assert stored[0].memory.memory_key == "answer_style"


def test_chat_survives_memory_failure(client, indexed_txt, monkeypatch):
    def broken_context(*args, **kwargs):
        raise RuntimeError("memory backend unavailable")

    monkeypatch.setattr(chat_service, "build_context", broken_context)

    response = _chat(client, question="What does the document say about caching?")

    assert response.status_code == 200, response.text
    assert response.json()["retrieved_chunks"]


def test_chat_persists_the_turn(client, indexed_txt):
    session_id = memory_context.session_id_for(1)
    before = len(memory_context.load_recent_rows(session_id, limit=1000))

    response = _chat(client, question="What does the document say about caching?")

    assert response.status_code == 200, response.text
    after = len(memory_context.load_recent_rows(session_id, limit=1000))
    assert after == before + 2


def test_chat_passes_recent_history_to_the_chain(client, indexed_txt, monkeypatch):
    first = _chat(client, question="What does the document say about caching?")
    assert first.status_code == 200, first.text

    captured: dict = {}
    real_get_qa_chain = chat_service.get_qa_chain

    def spy(**kwargs):
        captured.update(kwargs)
        return real_get_qa_chain(**kwargs)

    monkeypatch.setattr(chat_service, "get_qa_chain", spy)

    second = _chat(client, question="Why does that help latency?")
    assert second.status_code == 200, second.text

    assert "User:" in captured["history_text"]
    assert "Assistant:" in captured["history_text"]


def test_memory_can_be_disabled(client, indexed_txt, monkeypatch):
    session_id = memory_context.session_id_for(1)
    before = len(memory_context.load_recent_rows(session_id, limit=1000))

    monkeypatch.setattr(chat_service.settings, "memory_enabled", False)

    response = _chat(client, question="What does the document say about caching?")

    assert response.status_code == 200, response.text
    after = len(memory_context.load_recent_rows(session_id, limit=1000))
    assert after == before
