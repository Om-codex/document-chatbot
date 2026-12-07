from langchain_core.chat_history import BaseChatMessageHistory
from langchain_core.messages import (
  AIMessage, BaseMessage, HumanMessage, SystemMessage,
)
from sqlalchemy import delete, select
from sqlalchemy.exc import IntegrityError

from database.connection import SessionLocal
from database.models import ChatMessage, ChatSession


class PostgresChatMessageHistory(BaseChatMessageHistory):
  """Database-backed short-term conversation history for one session."""

  def __init__(
    self,
    session_id: str,
    user_id: str,
    session_factory=SessionLocal,
  ):
    self.session_id = session_id
    self.user_id = user_id
    self.SessionFactory = session_factory
    self._ensure_session()

  def _ensure_session(self) -> None:
    with self.SessionFactory() as db:
      if db.get(ChatSession, self.session_id) is None:
        db.add(
          ChatSession(
            session_id=self.session_id,
            user_id=self.user_id,
          )
        )

        try:
          db.commit()
        except IntegrityError:
          # A concurrent first turn for the same user won the insert race.
          # The row exists now, so continuing is safe and keeps history.
          db.rollback()

  @property
  def messages(self) -> list[BaseMessage]:
    with self.SessionFactory() as db:
      rows = db.scalars(
        select(ChatMessage)
        .where(ChatMessage.session_id == self.session_id)
        .order_by(ChatMessage.id.asc())
      ).all()

    history: list[BaseMessage] = []

    for row in rows:
      if row.role == "human":
        history.append(HumanMessage(content=row.content))
      elif row.role == "ai":
        history.append(AIMessage(content=row.content))
      elif row.role == "system":
        history.append(SystemMessage(content=row.content))

    return history

  def add_message(self, message: BaseMessage) -> None:
    with self.SessionFactory() as db:
      db.add(
        ChatMessage(
          session_id=self.session_id,
          role=message.type,
          content=message.content,
        )
      )
      db.commit()

  def clear(self) -> None:
    with self.SessionFactory() as db:
      db.execute(
        delete(ChatMessage).where(
          ChatMessage.session_id == self.session_id
        )
      )
      db.commit()

  def add_turn(self, question: str, answer: str) -> list[int]:
    """Persist a full human/assistant turn in one transaction."""
    with self.SessionFactory() as db:
      rows = [
        ChatMessage(
          session_id=self.session_id,
          role="human",
          content=question,
        ),
        ChatMessage(
          session_id=self.session_id,
          role="ai",
          content=answer,
        ),
      ]

      db.add_all(rows)
      db.flush()

      message_ids = [row.id for row in rows]

      db.commit()

      return message_ids