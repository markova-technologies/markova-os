"""
Markova OS — Hardened Document Extractors & Amharic-Aware Chunker (P0-RAG-017 / F-17)
─────────────────────────────────────────────────────────────────────────────────────
Supports real UTF-8 text extraction from:
  - .pdf  (pypdf — magic-byte verified, encrypted rejected, max 300 pages)
  - .docx (python-docx — ZIP bomb ratio guard, max 100 MB decompressed)
  - .xlsx (openpyxl read_only=True, data_only=True — max 50,000 cells, ZIP bomb guard)
  - .txt / .md / .csv / .json (strict UTF-8 validation, rejects binary blobs)
"""

from __future__ import annotations

import csv
import io
import json
import re
import zipfile
from typing import List

MAX_UPLOAD_BYTES = 25 * 1024 * 1024      # 25 MB hard cap
MAX_DECOMPRESSED_BYTES = 100 * 1024 * 1024  # 100 MB zip-bomb ceiling
MAX_COMPRESSION_RATIO = 30.0
MAX_PDF_PAGES = 300
MAX_XLSX_CELLS = 50_000

ALLOWED_EXTENSIONS = frozenset({".txt", ".md", ".csv", ".json", ".pdf", ".docx", ".xlsx"})


class DocumentParseError(ValueError):
    """Raised when an uploaded file is malformed, encrypted, unsupported, or unsafe."""

    def __init__(self, message: str, status_code: int = 400):
        super().__init__(message)
        self.status_code = status_code


def _guard_zip_bomb(raw_bytes: bytes) -> None:
    if not raw_bytes.startswith(b"PK\x03\x04"):
        raise DocumentParseError("Invalid Office container magic bytes (expected ZIP/OOXML).", status_code=415)
    try:
        with zipfile.ZipFile(io.BytesIO(raw_bytes)) as zf:
            total_uncompressed = 0
            for info in zf.infolist():
                if info.file_size > MAX_DECOMPRESSED_BYTES:
                    raise DocumentParseError("Uploaded archive exceeds safe decompression ceiling.", status_code=400)
                total_uncompressed += info.file_size
                if total_uncompressed > MAX_DECOMPRESSED_BYTES:
                    raise DocumentParseError("Potential ZIP decompression bomb rejected.", status_code=400)
            compressed_len = max(len(raw_bytes), 1)
            if (total_uncompressed / compressed_len) > MAX_COMPRESSION_RATIO and total_uncompressed > 5 * 1024 * 1024:
                raise DocumentParseError("Suspicious archive compression ratio rejected.", status_code=400)
    except zipfile.BadZipFile as exc:
        raise DocumentParseError("Corrupted OOXML archive.", status_code=400) from exc


def _extract_pdf(raw_bytes: bytes) -> str:
    if not raw_bytes.startswith(b"%PDF-"):
        raise DocumentParseError("Invalid PDF magic header.", status_code=415)
    from pypdf import PdfReader

    reader = PdfReader(io.BytesIO(raw_bytes))
    if reader.is_encrypted:
        raise DocumentParseError("Password-protected/encrypted PDFs cannot be indexed.", status_code=400)
    if len(reader.pages) > MAX_PDF_PAGES:
        raise DocumentParseError(f"PDF exceeds maximum allowed {MAX_PDF_PAGES} pages.", status_code=400)

    parts: List[str] = []
    for page in reader.pages:
        txt = page.extract_text() or ""
        if txt.strip():
            parts.append(txt.strip())
    return "\n\n".join(parts)


def _extract_docx(raw_bytes: bytes) -> str:
    _guard_zip_bomb(raw_bytes)
    import docx

    doc = docx.Document(io.BytesIO(raw_bytes))
    parts: List[str] = []
    for p in doc.paragraphs:
        if p.text and p.text.strip():
            parts.append(p.text.strip())
    for table in doc.tables:
        for row in table.rows:
            cells = [c.text.strip() for c in row.cells if c.text and c.text.strip()]
            if cells:
                parts.append(" | ".join(cells))
    return "\n\n".join(parts)


def _extract_xlsx(raw_bytes: bytes) -> str:
    _guard_zip_bomb(raw_bytes)
    import openpyxl

    wb = openpyxl.load_workbook(io.BytesIO(raw_bytes), read_only=True, data_only=True)
    parts: List[str] = []
    cell_count = 0
    try:
        for sheet_name in wb.sheetnames:
            ws = wb[sheet_name]
            sheet_lines: List[str] = [f"Sheet: {sheet_name}"]
            for row in ws.iter_rows(values_only=True):
                vals = []
                for v in row:
                    cell_count += 1
                    if cell_count > MAX_XLSX_CELLS:
                        raise DocumentParseError(
                            f"Spreadsheet exceeds maximum allowed {MAX_XLSX_CELLS:,} cells.",
                            status_code=400,
                        )
                    if v is not None and str(v).strip():
                        vals.append(str(v).strip())
                if vals:
                    sheet_lines.append(" | ".join(vals))
            if len(sheet_lines) > 1:
                parts.append("\n".join(sheet_lines))
    finally:
        wb.close()
    return "\n\n".join(parts)


def _extract_plain(raw_bytes: bytes, ext: str) -> str:
    # Reject obvious disguised executables/binaries (MZ, ELF, Mach-O, PDF, ZIP)
    if raw_bytes.startswith((b"MZ", b"\x7fELF", b"\xfe\xed\xfa", b"%PDF-", b"PK\x03\x04")):
        raise DocumentParseError(f"Binary payload disguised as {ext} rejected.", status_code=415)
    try:
        text = raw_bytes.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise DocumentParseError("File must be valid UTF-8 encoded text.", status_code=400) from exc

    if ext == ".json":
        obj = json.loads(text)
        return json.dumps(obj, ensure_ascii=False, indent=2)
    if ext == ".csv":
        reader = csv.reader(io.StringIO(text))
        return "\n".join(" | ".join(c.strip() for c in row if c.strip()) for row in reader if any(row))
    return text


def sanitize_extracted_text(text: str) -> str:
    """Remove null bytes, control chars, and prompt-injection delimiter escape tags."""
    cleaned = (text or "").replace("\x00", "")
    # Strip ASCII control characters except \n, \r, \t
    cleaned = re.sub(r"[\x01-\x08\x0b\x0c\x0e-\x1f\x7f]", "", cleaned)
    # Prevent untrusted document content from breaking out of <untrusted_knowledge_context> fences (F-13)
    cleaned = re.sub(r"</?\s*untrusted_knowledge_context\s*>", "", cleaned, flags=re.IGNORECASE)
    cleaned = re.sub(r"</?\s*tool_call\s*>", "", cleaned, flags=re.IGNORECASE)
    cleaned = re.sub(r"\n{3,}", "\n\n", cleaned)
    return cleaned.strip()


def chunk_text_amharic_aware(text: str, chunk_size: int = 1200, overlap: int = 180) -> List[str]:
    """
    Split text cleanly along paragraphs, English periods, and Ge'ez/Amharic sentence delimiter (`።`)
    so Amharic words and clauses are preserved intact for hybrid pgvector + lexical RAG.
    """
    text = sanitize_extracted_text(text)
    if not text:
        return []
    if len(text) <= chunk_size:
        return [text]

    # Split into sentence-like segments keeping delimiters
    segments = re.split(r"(?<=[።.!?])\s+|\n\n+", text)
    chunks: List[str] = []
    current = ""

    for seg in segments:
        seg = seg.strip()
        if not seg:
            continue
        if len(seg) > chunk_size:
            # Hard-wrap exceptionally long unbroken segment cleanly
            if current:
                chunks.append(current.strip())
                current = ""
            step = max(1, chunk_size - overlap)
            for idx in range(0, len(seg), step):
                piece = seg[idx : idx + chunk_size].strip()
                if piece:
                    chunks.append(piece)
            continue

        candidate = f"{current}\n{seg}".strip() if current else seg
        if len(candidate) <= chunk_size:
            current = candidate
        else:
            if current:
                chunks.append(current.strip())
            tail = current[-overlap:].strip() if overlap > 0 and len(current) > overlap else ""
            current = f"{tail}\n{seg}".strip() if tail else seg

    if current.strip():
        chunks.append(current.strip())

    return chunks


def extract_and_chunk(raw_bytes: bytes, ext: str, chunk_size: int = 1200, overlap: int = 180) -> List[str]:
    """Synchronous CPU/IO entrypoint intended to run inside `asyncio.to_thread`."""
    ext = (ext or "").lower().strip()
    if ext not in ALLOWED_EXTENSIONS:
        raise DocumentParseError(
            f"Unsupported file type '{ext}'. Allowed: {sorted(ALLOWED_EXTENSIONS)}",
            status_code=415,
        )
    if len(raw_bytes) > MAX_UPLOAD_BYTES:
        raise DocumentParseError(
            f"File size {len(raw_bytes):,} bytes exceeds 25 MB maximum.",
            status_code=413,
        )

    if ext == ".pdf":
        raw_text = _extract_pdf(raw_bytes)
    elif ext == ".docx":
        raw_text = _extract_docx(raw_bytes)
    elif ext == ".xlsx":
        raw_text = _extract_xlsx(raw_bytes)
    else:
        raw_text = _extract_plain(raw_bytes, ext)

    chunks = chunk_text_amharic_aware(raw_text, chunk_size=chunk_size, overlap=overlap)
    if not chunks:
        raise DocumentParseError("No readable text content could be extracted from the uploaded file.", status_code=400)
    return chunks
