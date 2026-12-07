import logging
import tempfile
from pathlib import Path
from typing import BinaryIO

from config.settings import settings
from ingestion.exceptions import (
    DocumentLoadingError,
    EmptyDocumentError as IngestionEmptyDocumentError,
    UnsupportedDocumentFormatError,
)
from ingestion.pipeline import generate_document_id, ingest_document
from services.exceptions import (
    DocumentDeletionError,
    DocumentNotFoundError,
    DocumentStorageError,
    DocumentTooLargeError,
    EmptyDocumentError,
    InvalidDocumentIdError,
    MalformedDocumentError,
    UnsupportedDocumentError,
)
from utils.file_validation import FileSignatureError, validate_file_signature
from utils.helpers import extension_of, sanitize_filename
from utils.validation import InvalidDocumentIdError as InvalidDocumentIdFormatError
from utils.validation import validate_doc_id
from vectorstore.qdrant_store import (
    add_documents,
    count_document_chunks,
    delete_documents,
    document_exists,
    get_all_documents,
)

logger = logging.getLogger(__name__)


# Configuration is read once at import time.  Tests override these module-level
# values with temporary paths and small limits.
UPLOAD_DIR = settings.upload_directory
ALLOWED_EXTENSIONS = settings.allowed_extensions
MAX_FILE_SIZE = settings.max_file_size_bytes
READ_CHUNK_SIZE = settings.upload_read_chunk_size


def _cleanup_upload(file_path: Path, user_id: int, doc_id: str | None, existed_before: bool) -> None:
    """Best-effort cleanup after a failed upload.

    Vector cleanup is only attempted for a brand-new document.  When replacing
    an existing document, deleting all vectors here would destroy the previous
    working version.
    """

    if doc_id and not existed_before:
        try:
            delete_documents(user_id, doc_id)
            logger.info("Cleaned up partial vectors: doc_id=%s", doc_id[:12])
        except Exception:
            logger.exception("Failed to clean up partial vectors: doc_id=%s", doc_id[:12])

    if file_path and file_path.exists():
        try:
            file_path.unlink()
            logger.info("Removed temporary upload file: %s", file_path.name)
        except OSError:
            logger.exception("Failed to remove temporary upload file: %s", file_path.name)


# -----------------------------------------
# Upload Document
# -----------------------------------------

def upload_document(user_id: int, filename: str, file_stream: BinaryIO) -> dict:
    """Stream, validate, ingest and index a single uploaded document."""

    try:
        original_filename = sanitize_filename(filename)
    except ValueError as exc:
        raise ValueError(str(exc)) from exc

    extension = extension_of(original_filename)

    if extension not in ALLOWED_EXTENSIONS:
        raise UnsupportedDocumentError(
            "Unsupported file format. Upload PDF, DOCX, or TXT."
        )

    # Temporary storage only -- the file is deleted after successful ingestion.
    # Qdrant persists the chunk text and metadata, so the original file is not
    # needed after vectors are stored.
    temp_dir = Path(tempfile.mkdtemp(prefix="document-chatbot-upload-"))
    file_path = temp_dir / original_filename

    logger.info(
        "Upload started: filename=%s extension=%s temp_dir=%s",
        original_filename,
        extension,
        temp_dir.name,
    )

    doc_id: str | None = None
    existed_before = False

    try:
        total_size = 0

        with open(file_path, "wb") as destination:
            while True:
                chunk = file_stream.read(READ_CHUNK_SIZE)

                if not chunk:
                    break

                total_size += len(chunk)

                if total_size > MAX_FILE_SIZE:
                    raise DocumentTooLargeError(
                        f"File exceeds the {MAX_FILE_SIZE // (1024 * 1024)} MB upload limit."
                    )

                destination.write(chunk)

        if total_size == 0:
            raise EmptyDocumentError("Uploaded file is empty.")

        logger.info(
            "Upload received: filename=%s bytes=%d",
            original_filename,
            total_size,
        )

        try:
            validate_file_signature(file_path, extension)
        except FileSignatureError as exc:
            raise MalformedDocumentError(str(exc)) from exc

        logger.info(
            "File validation completed: filename=%s extension=%s",
            original_filename,
            extension,
        )

        # Compute document ID from file contents before ingestion.
        # If the document already exists in Qdrant, skip ingestion and
        # embedding entirely -- this saves Gemini API calls on re-uploads
        # and after rate-limit resets.
        doc_id = generate_document_id(str(file_path))
        existed_before = document_exists(user_id, doc_id)

        if existed_before:
            logger.info(
                "Document already indexed, skipping ingestion: filename=%s doc_id=%s",
                original_filename,
                doc_id[:12],
            )

            # Clean up the temporary file -- Qdrant already has the durable copy.
            try:
                file_path.unlink()
                temp_dir.rmdir()
            except OSError:
                logger.exception("Failed to remove temporary file: %s", file_path.name)

            return {
                "message": "Document already indexed.",
                "filename": original_filename,
                "doc_id": doc_id,
                "total_chunks": count_document_chunks(user_id, doc_id),
                "file_size_bytes": total_size,
                "duplicate": True,
            }

        try:
            chunks = ingest_document(
                file_path = str(file_path),
                user_id = user_id
                )
        except UnsupportedDocumentFormatError as exc:
            raise UnsupportedDocumentError(str(exc)) from exc
        except IngestionEmptyDocumentError as exc:
            raise EmptyDocumentError(str(exc)) from exc
        except DocumentLoadingError as exc:
            raise MalformedDocumentError(str(exc)) from exc

        if not chunks:
            raise EmptyDocumentError("No text could be extracted from the document.")

        # Verify the ingested chunks match the pre-computed doc_id.
        if chunks[0].metadata.get("doc_id") != doc_id:
            raise ValueError("Ingested document ID does not match pre-computed ID.")


        existed_before = False  # Already confirmed it does not exist above.

        logger.info(
            "Document loaded: filename=%s doc_id=%s chunks=%d replacement=%s",
            original_filename,
            doc_id[:12],
            len(chunks),
            existed_before,
        )

        try:
            add_documents(chunks)
        except Exception as exc:
            raise DocumentStorageError(
                "The document could not be stored in the vector database."
            ) from exc

        logger.info(
            "Vector insertion completed: filename=%s doc_id=%s chunks=%d",
            original_filename,
            doc_id[:12],
            len(chunks),
        )

        # Delete the temporary file -- Qdrant now holds the durable copy.
        try:
            file_path.unlink()
            temp_dir.rmdir()
            logger.info(
                "Removed temporary file after successful ingestion: %s",
                original_filename,
            )
        except OSError:
            logger.exception("Failed to remove temporary file: %s", file_path.name)

        return {
            "message": "Document uploaded and indexed successfully.",
            "user_id": user_id,
            "filename": original_filename,
            "doc_id": doc_id,
            "total_chunks": len(chunks),
            "file_size_bytes": total_size,
        }

    except Exception:
        logger.exception(
            "Upload failed: filename=%s doc_id=%s",
            original_filename,
            doc_id[:12] if doc_id else "n/a",
        )
        _cleanup_upload(file_path, user_id, doc_id, existed_before)
        raise


# -----------------------------------------
# List Documents
# -----------------------------------------

def list_documents(user_id: int) -> dict:
    """Return summaries for every indexed document."""

    documents = get_all_documents(user_id)

    logger.debug("Document listing requested: count=%d", len(documents))

    return {
        "total_documents": len(documents),
        "documents": documents,
    }


# -----------------------------------------
# Delete Document
# -----------------------------------------

def delete_document(user_id: int, doc_id: str) -> dict:
    """Delete vectors belonging to ``doc_id``.

    Original files are not stored persistently -- they are temporary during
    ingestion only.  Deletion removes vectors from Qdrant.
    """

    try:
        validate_doc_id(doc_id)
    except InvalidDocumentIdFormatError as exc:
        raise InvalidDocumentIdError(str(exc)) from exc

    documents = get_all_documents(user_id = user_id)
    document = next((item for item in documents if item["doc_id"] == doc_id), None)

    if document is None:
        raise DocumentNotFoundError("Document not found.")

    logger.info(
        "Document deletion started: doc_id=%s filename=%s",
        doc_id[:12],
        document.get("filename"),
    )

    try:
        delete_documents(user_id, doc_id)
    except Exception as exc:
        logger.exception("Vector deletion failed: doc_id=%s", doc_id[:12])
        raise DocumentDeletionError("Failed to delete the document vectors.") from exc

    logger.info("Vector deletion completed: doc_id=%s", doc_id[:12])

    return {
        "message": "Document deleted successfully.",
        "doc_id": doc_id,
        "filename": document["filename"],
        "deleted_files": 0,
        "vectors_deleted": True,
        "warnings": [],
    }
