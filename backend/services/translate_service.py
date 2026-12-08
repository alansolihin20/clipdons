import logging
import re
from typing import Any, Dict, List, Optional

import httpx

logger = logging.getLogger("cheat-clip-pro.translate")

SUPPORTED_TRANSLATE_LANGUAGES: Dict[str, str] = {
    "id": "Indonesian",
    "en": "English",
    "ms": "Malay",
    "ja": "Japanese",
    "ko": "Korean",
    "ar": "Arabic",
    "zh-cn": "Chinese (Simplified)",
    "es": "Spanish",
    "fr": "French",
    "de": "German",
    "th": "Thai",
    "vi": "Vietnamese",
}

_DELIM = "\n<<<CLIPLOOP_SEP>>>\n"


def normalize_translate_target(target_language: Optional[str]) -> Optional[str]:
    raw = (target_language or "").strip().lower()
    if not raw or raw in ("none", "original", "off", "auto", "asli"):
        return None
    if raw == "zh":
        return "zh-CN"
    if raw == "zh-cn":
        return "zh-CN"
    return raw


def _google_translate_text(client: httpx.Client, text: str, target_lang: str, source_lang: str = "auto") -> str:
    resp = client.get(
        "https://translate.googleapis.com/translate_a/single",
        params={
            "client": "gtx",
            "sl": source_lang or "auto",
            "tl": target_lang,
            "dt": "t",
            "q": text,
        },
    )
    resp.raise_for_status()
    payload = resp.json()
    if isinstance(payload, list) and payload and isinstance(payload[0], list):
        return "".join(str(seg[0]) for seg in payload[0] if isinstance(seg, list) and seg and seg[0] is not None)
    return text


def translate_texts_batch(
    texts: List[str],
    target_language: str,
    source_language: str = "auto",
) -> List[str]:
    """
    Translates a list of subtitle line strings efficiently in small batches with
    delimiter safety and per-line fallback. Never raises on network failure.
    """
    tl = normalize_translate_target(target_language)
    if not tl or not texts:
        return list(texts)

    cleaned = [str(t or "").strip() for t in texts]
    results = list(cleaned)

    try:
        with httpx.Client(timeout=12.0, follow_redirects=True) as client:
            batch_indices: List[int] = []
            batch_chars = 0

            def _flush_batch(indices: List[int]) -> None:
                if not indices:
                    return
                joined = _DELIM.join(cleaned[idx] for idx in indices)
                try:
                    translated_blob = _google_translate_text(client, joined, tl, source_language)
                    # Delimiter may acquire spaces around tokens after translation
                    parts = re.split(r"\s*<<<\s*CLIPLOOP_SEP\s*>>>\s*", translated_blob)
                    if len(parts) == len(indices):
                        for i_pos, orig_idx in enumerate(indices):
                            candidate = parts[i_pos].strip()
                            if candidate:
                                results[orig_idx] = candidate
                        return
                except Exception as batch_err:
                    logger.debug(f"Batch translate fallback ({len(indices)} cues): {batch_err}")

                # Safe line-by-line fallback if delimiter count mismatched
                for orig_idx in indices:
                    line_val = cleaned[orig_idx]
                    if not line_val:
                        continue
                    try:
                        tr_line = _google_translate_text(client, line_val, tl, source_language).strip()
                        if tr_line:
                            results[orig_idx] = tr_line
                    except Exception as single_err:
                        logger.warning(f"Line translate skipped: {single_err}")

            for idx, txt in enumerate(cleaned):
                if not txt:
                    continue
                if batch_indices and (batch_chars + len(txt) > 1500 or len(batch_indices) >= 18):
                    _flush_batch(batch_indices)
                    batch_indices = []
                    batch_chars = 0
                batch_indices.append(idx)
                batch_chars += len(txt) + len(_DELIM)

            if batch_indices:
                _flush_batch(batch_indices)
    except Exception as exc:
        logger.warning(f"Subtitle translation service error: {exc}")

    return results


def _build_even_words_for_cue(text: str, c_start: float, c_end: float) -> List[Dict[str, Any]]:
    tokens = [tok.strip() for tok in str(text or "").split() if tok.strip()]
    if not tokens:
        return []
    safe_end = max(c_start + 0.18, c_end)
    w_dur = max(0.08, (safe_end - c_start) / len(tokens))
    out: List[Dict[str, Any]] = []
    for idx, tok in enumerate(tokens):
        ws = c_start + idx * w_dur
        we = c_end if idx == len(tokens) - 1 else min(safe_end, ws + w_dur)
        out.append({
            "word": tok,
            "start": round(ws, 3),
            "end": round(max(ws + 0.08, we), 3),
        })
    return out


def translate_subtitle_cues(
    cues: List[Dict[str, Any]],
    target_language: str,
    source_language: str = "auto",
) -> List[Dict[str, Any]]:
    """
    Translates cue strings while preserving exact start/end timestamps and regenerating
    word-level timings so kinetic typography animations remain synchronized.
    """
    tl = normalize_translate_target(target_language)
    if not cues or not tl:
        return [dict(c) for c in (cues or [])]

    raw_texts = [str(c.get("text", "")).strip() for c in cues]
    translated_texts = translate_texts_batch(raw_texts, tl, source_language=source_language)

    translated_cues: List[Dict[str, Any]] = []
    for cue, new_text in zip(cues, translated_texts):
        c_start = max(0.0, float(cue.get("start", 0.0)))
        c_end = max(c_start + 0.25, float(cue.get("end", c_start + 0.6)))
        final_text = (new_text or str(cue.get("text", ""))).strip()
        if not final_text:
            continue
        translated_cues.append({
            "start": round(c_start, 3),
            "end": round(c_end, 3),
            "text": final_text,
            "words": _build_even_words_for_cue(final_text, c_start, c_end),
        })
    return translated_cues


def translate_word_tokens(
    words: List[Dict[str, Any]],
    target_language: str,
    source_language: str = "auto",
) -> List[Dict[str, Any]]:
    """
    Packs raw word tokens into natural phrase cues via `build_subtitle_cues`, translates them,
    and expands them back into timed word tokens ready for ASS rendering.
    """
    tl = normalize_translate_target(target_language)
    if not words or not tl:
        return words

    from backend.video_engine import build_subtitle_cues

    cues = build_subtitle_cues(words)
    if not cues:
        return words

    translated_cues = translate_subtitle_cues(cues, tl, source_language=source_language)
    out_words: List[Dict[str, Any]] = []
    for cue in translated_cues:
        out_words.extend(cue.get("words") or _build_even_words_for_cue(cue["text"], cue["start"], cue["end"]))
    return out_words or words
