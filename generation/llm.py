import logging
from functools import lru_cache

from langchain_groq import ChatGroq

from config.settings import settings
from generation.exceptions import LLMNotConfiguredError

logger = logging.getLogger(__name__)


@lru_cache(maxsize=4)
def get_llm(reasoning_effort: str | None = None) -> ChatGroq:
    """Create a Groq client once per (model, reasoning effort) pair.

    ``max_retries`` is handled by the SDK.  We do not add a second retry loop in
    application code, which would multiply latency and cost on rate limits.
    ``reasoning_effort`` only applies to gpt-oss models; other models ignore it
    so a config change does not turn into a provider 400.
    """

    if settings.groq_api_key is None:
        raise LLMNotConfiguredError("GROQ_API_KEY is not configured.")

    supports_reasoning = "gpt-oss" in settings.llm_model.lower()
    effort = reasoning_effort if supports_reasoning else None

    logger.info(
        "Creating Groq client: model=%s temperature=%s max_retries=%d "
        "max_tokens=%d reasoning_effort=%s",
        settings.llm_model,
        settings.llm_temperature,
        settings.llm_max_retries,
        settings.llm_max_tokens,
        effort or "default",
    )

    return ChatGroq(
        model=settings.llm_model,
        temperature=settings.llm_temperature,
        max_retries=settings.llm_max_retries,
        timeout=settings.llm_timeout_seconds,
        max_tokens=settings.llm_max_tokens,
        reasoning_effort=effort,
        api_key=settings.groq_api_key.get_secret_value(),
    )
