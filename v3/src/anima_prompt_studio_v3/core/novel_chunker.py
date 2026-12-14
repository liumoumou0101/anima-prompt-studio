"""Chapter-aware semantic chunker for long-form Chinese/English novels (up to 100k+ chars)."""
from __future__ import annotations

from dataclasses import dataclass
import re

# Matches common Chinese/English chapter headings on their own line.
_CHAPTER_HEADING_RE = re.compile(
    r"^(?:"
    r"第[零一二三四五六七八九十百千万两0-9]{1,8}[章节回卷集部篇幕話话](?:[\s:：、.\-—·].{0,60})?"
    r"|(?:chapter|ch\.?|part|episode|ep\.?)\s*[0-9ivxlcdm]+(?:[\s:：.\-—].{0,60})?"
    r"|(?:序章|楔子|引子|尾声|终章|番外(?:[\s:：·\-—].{0,40})?|后记)"
    r")$",
    re.IGNORECASE,
)


@dataclass(frozen=True)
class NovelChunkSpec:
    chunk_index: int
    chapter_index: int
    chapter_title: str
    text: str
    overlap_prefix: str
    char_count: int


def normalize_novel_text(raw: str) -> str:
    text = raw.replace("\r\n", "\n").replace("\r", "\n").strip()
    # Collapse 3+ consecutive blank lines into 2 newlines while keeping paragraph breaks.
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text


def _is_chapter_heading(line: str) -> bool:
    stripped = line.strip()
    if not stripped or len(stripped) > 80:
        return False
    return bool(_CHAPTER_HEADING_RE.match(stripped))


def split_into_chapters(raw: str) -> list[tuple[str, str]]:
    """Split raw text into (chapter_title, body_text) pairs."""
    text = normalize_novel_text(raw)
    if not text:
        return []
    lines = text.split("\n")
    chapters: list[tuple[str, list[str]]] = []
    current_title = "正文"
    current_lines: list[str] = []
    found_heading = False

    for line in lines:
        if _is_chapter_heading(line):
            if any(item.strip() for item in current_lines):
                chapters.append((current_title, current_lines))
            current_title = line.strip()
            current_lines = []
            found_heading = True
        else:
            current_lines.append(line)

    if any(item.strip() for item in current_lines) or (found_heading and current_title):
        chapters.append((current_title, current_lines))

    result: list[tuple[str, str]] = []
    for title, body_lines in chapters:
        body = "\n".join(body_lines).strip()
        if body:
            result.append((title, body))
    if not result and text:
        result.append(("正文", text))
    return result


def _split_oversized_paragraph(paragraph: str, max_chars: int) -> list[str]:
    """Fallback splitter when a single paragraph exceeds max_chars."""
    if len(paragraph) <= max_chars:
        return [paragraph]
    sentences = re.split(r"(?<=[。！？!?…”』」\n])", paragraph)
    parts: list[str] = []
    buf: list[str] = []
    buf_len = 0
    for sentence in sentences:
        if not sentence:
            continue
        if len(sentence) > max_chars:
            if buf:
                parts.append("".join(buf).strip())
                buf, buf_len = [], 0
            for start in range(0, len(sentence), max_chars):
                piece = sentence[start:start + max_chars].strip()
                if piece:
                    parts.append(piece)
            continue
        if buf and buf_len + len(sentence) > max_chars:
            parts.append("".join(buf).strip())
            buf, buf_len = [], 0
        buf.append(sentence)
        buf_len += len(sentence)
    if buf:
        parts.append("".join(buf).strip())
    return [p for p in parts if p]


def chunk_novel_text(
    raw: str,
    *,
    target_chars: int = 3800,
    max_chars: int = 4600,
    overlap_chars: int = 220,
) -> list[NovelChunkSpec]:
    """Split novel text into chapter-aware chunks with paragraph boundaries and overlap."""
    chapters = split_into_chapters(raw)
    if not chapters:
        return []

    chunks: list[NovelChunkSpec] = []
    chunk_index = 0
    for chapter_index, (chapter_title, body) in enumerate(chapters):
        raw_paragraphs = [p.strip() for p in re.split(r"\n+", body) if p.strip()]
        paragraphs: list[str] = []
        for para in raw_paragraphs:
            paragraphs.extend(_split_oversized_paragraph(para, max_chars))

        chapter_pieces: list[str] = []
        buf: list[str] = []
        buf_len = 0
        for para in paragraphs:
            projected = buf_len + (1 if buf else 0) + len(para)
            if buf and projected > max_chars:
                chapter_pieces.append("\n".join(buf))
                buf, buf_len = [], 0
            buf.append(para)
            buf_len += (1 if len(buf) > 1 else 0) + len(para)
            if buf_len >= target_chars:
                chapter_pieces.append("\n".join(buf))
                buf, buf_len = [], 0
        if buf:
            # Merge a tiny trailing fragment (< 400 chars) into the previous chunk if it fits safely.
            tail = "\n".join(buf)
            if chapter_pieces and len(tail) < 400 and len(chapter_pieces[-1]) + len(tail) + 1 <= max_chars + 400:
                chapter_pieces[-1] = f"{chapter_pieces[-1]}\n{tail}"
            else:
                chapter_pieces.append(tail)

        prev_tail = ""
        total_in_chapter = len(chapter_pieces)
        for part_idx, piece in enumerate(chapter_pieces):
            display_title = (
                f"{chapter_title} ({part_idx + 1}/{total_in_chapter})"
                if total_in_chapter > 1
                else chapter_title
            )
            chunks.append(
                NovelChunkSpec(
                    chunk_index=chunk_index,
                    chapter_index=chapter_index,
                    chapter_title=display_title,
                    text=piece,
                    overlap_prefix=prev_tail,
                    char_count=len(piece),
                )
            )
            chunk_index += 1
            prev_tail = piece[-overlap_chars:].strip() if overlap_chars > 0 and len(piece) > 60 else ""

    return chunks
