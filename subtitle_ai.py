#!/usr/bin/env python3
"""English speech recognition + English-to-Sinhala subtitle translation.

The source media is assumed to contain English speech. Whisper is therefore
loaded from the English-only medium.en checkpoint and called with
language='en', task='transcribe'.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import sys
import tempfile
import time
from pathlib import Path
from typing import Any, Iterable

ROOT = Path(__file__).resolve().parent
try:
    from dotenv import load_dotenv  # type: ignore
    load_dotenv(ROOT / ".env", override=False)
except ImportError:
    # The worker receives .env through Node's dotenv; standalone use remains
    # supported with environment variables or defaults if python-dotenv is absent.
    pass

MODELS = Path(os.getenv("MODELS_DIR", ROOT / "models")).resolve()
WHISPER_REPO = os.getenv("WHISPER_MODEL_ID", "Systran/faster-whisper-medium.en")
WHISPER_DIR = Path(os.getenv("WHISPER_MODEL_DIR", MODELS / "faster-whisper-medium-en")).resolve()
HPLT_REPO = os.getenv("TRANSLATION_MODEL_ID", "HPLT/translate-en-si-v2.0-hplt_opus")
HPLT_SOURCE_DIR = Path(os.getenv("TRANSLATION_SOURCE_DIR", MODELS / "hplt-source")).resolve()
HPLT_CT2_DIR = Path(os.getenv("TRANSLATION_MODEL_DIR", MODELS / "hplt-en-si-ct2-int8")).resolve()

WHISPER_COMPUTE_TYPE = os.getenv("WHISPER_COMPUTE_TYPE", "int8")
WHISPER_CPU_THREADS = max(1, int(os.getenv("WHISPER_CPU_THREADS", "2")))
TRANSLATION_CPU_THREADS = max(1, int(os.getenv("TRANSLATION_CPU_THREADS", "2")))
WHISPER_BEAM_SIZE = max(1, int(os.getenv("WHISPER_BEAM_SIZE", "5")))
TRANSLATION_BEAM_SIZE = max(1, int(os.getenv("TRANSLATION_BEAM_SIZE", "4")))


def emit(event: str, **payload: Any) -> None:
    print(json.dumps({"event": event, **payload}, ensure_ascii=False), flush=True)


def get_duration(media_path: Path) -> float:
    """Read media duration through PyAV (also used internally by faster-whisper)."""
    try:
        import av  # type: ignore
        with av.open(str(media_path)) as container:
            if container.duration:
                return float(container.duration) / float(av.time_base)
            if container.streams.audio:
                stream = container.streams.audio[0]
                if stream.duration and stream.time_base:
                    return float(stream.duration * stream.time_base)
    except Exception:
        pass
    return 0.0


def download_whisper_model() -> Path:
    from huggingface_hub import snapshot_download

    WHISPER_DIR.parent.mkdir(parents=True, exist_ok=True)
    required = ["config.json", "model.bin", "tokenizer.json", "vocabulary.txt"]
    if all((WHISPER_DIR / name).is_file() for name in required):
        return WHISPER_DIR

    emit("progress", stage="Downloading Whisper medium.en model", progress=2,
         detail=f"Hugging Face: {WHISPER_REPO}")
    snapshot_download(
        repo_id=WHISPER_REPO,
        local_dir=str(WHISPER_DIR),
        allow_patterns=[
            "config.json", "model.bin", "tokenizer.json", "vocabulary.txt",
            "preprocessor_config.json", "README.md", ".gitattributes",
        ],
    )
    missing = [name for name in required if not (WHISPER_DIR / name).is_file()]
    if missing:
        raise RuntimeError(f"Whisper download is incomplete; missing: {', '.join(missing)}")
    return WHISPER_DIR


def download_hplt_source() -> tuple[Path, Path]:
    from huggingface_hub import hf_hub_download

    HPLT_SOURCE_DIR.mkdir(parents=True, exist_ok=True)
    files = ["model.npz.best-chrf.npz", "model.en-si.spm"]
    resolved: dict[str, Path] = {}
    for i, name in enumerate(files, start=1):
        target = HPLT_SOURCE_DIR / name
        if not target.is_file() or target.stat().st_size == 0:
            emit("progress", stage="Downloading English-to-Sinhala model", progress=5 + i * 2,
                 detail=f"{HPLT_REPO}: {name}")
            downloaded = Path(hf_hub_download(
                repo_id=HPLT_REPO,
                filename=name,
                local_dir=str(HPLT_SOURCE_DIR),
            ))
            if downloaded.resolve() != target.resolve() and downloaded.is_file():
                shutil.copy2(downloaded, target)
        resolved[name] = target
    for name, file_path in resolved.items():
        if not file_path.is_file() or file_path.stat().st_size == 0:
            raise RuntimeError(f"HPLT model download missing or empty: {name}")
    return resolved[files[0]], resolved[files[1]]


def create_marian_vocab(spm_path: Path, out_path: Path) -> None:
    """Write the YAML token->id vocabulary CTranslate2's Marian converter expects.

    JSON-quoted YAML scalars are used so special SentencePiece tokens are safe
    (including quotes, colons, and angle brackets).
    """
    import sentencepiece as spm  # type: ignore

    tokenizer = spm.SentencePieceProcessor(model_file=str(spm_path))
    lines = []
    for token_id in range(tokenizer.get_piece_size()):
        token = tokenizer.id_to_piece(token_id)
        lines.append(f"{json.dumps(token, ensure_ascii=False)}: {token_id}\n")
    out_path.write_text("".join(lines), encoding="utf-8")


def ensure_hplt_ct2_model() -> Path:
    import ctranslate2  # type: ignore
    from ctranslate2.converters import MarianConverter  # type: ignore

    model_file, spm_file = download_hplt_source()
    if (HPLT_CT2_DIR / "model.bin").is_file() and (HPLT_CT2_DIR / "config.json").is_file():
        return HPLT_CT2_DIR

    HPLT_CT2_DIR.parent.mkdir(parents=True, exist_ok=True)
    tmp_dir = HPLT_CT2_DIR.with_name(HPLT_CT2_DIR.name + ".building")
    if tmp_dir.exists():
        shutil.rmtree(tmp_dir)
    tmp_dir.mkdir(parents=True)

    src_vocab = HPLT_SOURCE_DIR / "source.vocab.yml"
    tgt_vocab = HPLT_SOURCE_DIR / "target.vocab.yml"
    create_marian_vocab(spm_file, src_vocab)
    # The HPLT EN-SI release uses one shared SentencePiece vocabulary.
    shutil.copyfile(src_vocab, tgt_vocab)

    emit("progress", stage="Preparing Sinhala translation model", progress=10,
         detail="Converting HPLT Marian model to CTranslate2 INT8")
    try:
        converter = MarianConverter(str(model_file), [str(src_vocab), str(tgt_vocab)])
        converter.convert(str(tmp_dir), quantization="int8")
        if not (tmp_dir / "model.bin").is_file() or not (tmp_dir / "config.json").is_file():
            raise RuntimeError("CTranslate2 conversion finished without model.bin/config.json")
        if HPLT_CT2_DIR.exists():
            shutil.rmtree(HPLT_CT2_DIR)
        tmp_dir.rename(HPLT_CT2_DIR)
    except Exception:
        shutil.rmtree(tmp_dir, ignore_errors=True)
        raise
    return HPLT_CT2_DIR


def load_whisper_model():
    from faster_whisper import WhisperModel  # type: ignore

    model_path = download_whisper_model()
    return WhisperModel(
        str(model_path),
        device="cpu",
        compute_type=WHISPER_COMPUTE_TYPE,
        cpu_threads=WHISPER_CPU_THREADS,
        num_workers=1,
    )


def load_translation_engine():
    import ctranslate2  # type: ignore
    import sentencepiece as spm  # type: ignore

    model_dir = ensure_hplt_ct2_model()
    spm_path = HPLT_SOURCE_DIR / "model.en-si.spm"
    tokenizer = spm.SentencePieceProcessor(model_file=str(spm_path))
    translator = ctranslate2.Translator(
        str(model_dir),
        device="cpu",
        compute_type="int8",
        intra_threads=TRANSLATION_CPU_THREADS,
        inter_threads=1,
    )
    return tokenizer, translator


def format_timestamp(seconds: float) -> str:
    milliseconds = max(0, int(round(float(seconds) * 1000)))
    hours, remainder = divmod(milliseconds, 3_600_000)
    minutes, remainder = divmod(remainder, 60_000)
    secs, millis = divmod(remainder, 1000)
    return f"{hours:02d}:{minutes:02d}:{secs:02d},{millis:03d}"


def clean_subtitle_text(value: str) -> str:
    value = re.sub(r"\s+", " ", str(value or "")).strip()
    return value.replace("\x00", "")


def build_word_cues(segments: Iterable[Any], duration: float) -> list[dict[str, Any]]:
    words: list[dict[str, Any]] = []
    for segment in segments:
        seg_text = clean_subtitle_text(getattr(segment, "text", ""))
        if not seg_text:
            continue
        start = max(0.0, float(getattr(segment, "start", 0.0) or 0.0))
        end = max(start + 0.15, float(getattr(segment, "end", start + 0.2) or start + 0.2))
        seg_words = list(getattr(segment, "words", None) or [])
        if seg_words and all(getattr(word, "start", None) is not None and getattr(word, "end", None) is not None for word in seg_words):
            for word in seg_words:
                text = clean_subtitle_text(getattr(word, "word", ""))
                if text:
                    w_start = max(start, float(word.start))
                    w_end = max(w_start + 0.08, float(word.end))
                    words.append({"start": w_start, "end": w_end, "text": text})
        else:
            parts = re.findall(r"\S+", seg_text)
            if not parts:
                continue
            # Allocate timing by character length to avoid equal-duration timing drift.
            weights = [max(1, len(p)) for p in parts]
            total_weight = sum(weights)
            cursor = start
            for part, weight in zip(parts, weights):
                piece_end = cursor + (end - start) * weight / total_weight
                words.append({"start": cursor, "end": piece_end, "text": part})
                cursor = piece_end

    words.sort(key=lambda item: (item["start"], item["end"]))
    cues: list[dict[str, Any]] = []
    current: list[dict[str, Any]] = []

    def flush() -> None:
        nonlocal current
        if not current:
            return
        text = " ".join(w["text"].strip() for w in current).strip()
        start_t = float(current[0]["start"])
        end_t = max(start_t + 0.15, float(current[-1]["end"]))
        if duration > 0:
            end_t = min(end_t, duration)
        if text and end_t > start_t:
            cues.append({"start": start_t, "end": end_t, "text": text})
        current = []

    for word in words:
        if not current:
            current = [word]
            continue
        text_now = " ".join(w["text"].strip() for w in current)
        pause = float(word["start"]) - float(current[-1]["end"])
        span = float(word["end"]) - float(current[0]["start"])
        punctuation_end = bool(re.search(r"[.!?][\"'’”)]*$", current[-1]["text"]))
        should_break = (
            len(current) >= 7
            or len(text_now) + len(word["text"]) + 1 > 48
            or span >= 4.5
            or pause > 0.65
            or punctuation_end
        )
        if should_break:
            flush()
        current.append(word)
    flush()

    # Resolve rare rounding overlaps while retaining each cue's original timing.
    for index in range(1, len(cues)):
        if cues[index]["start"] < cues[index - 1]["end"]:
            midpoint = (cues[index]["start"] + cues[index - 1]["end"]) / 2
            cues[index - 1]["end"] = max(cues[index - 1]["start"] + 0.08, midpoint)
            cues[index]["start"] = max(cues[index]["start"], midpoint)
    return [cue for cue in cues if cue["end"] > cue["start"] and cue["text"]]


def write_srt(cues: list[dict[str, Any]], output_path: Path) -> None:
    if not cues:
        raise RuntimeError("Whisper returned no speech cues; English subtitle would be empty.")
    blocks = []
    for index, cue in enumerate(cues, start=1):
        text = clean_subtitle_text(cue["text"])
        if not text:
            continue
        blocks.append(
            f"{index}\n{format_timestamp(cue['start'])} --> {format_timestamp(cue['end'])}\n{text}"
        )
    if not blocks:
        raise RuntimeError("No non-empty subtitle cues were generated.")
    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text("\n\n".join(blocks) + "\n", encoding="utf-8")


def parse_srt(path: Path) -> list[dict[str, Any]]:
    text = path.read_text(encoding="utf-8-sig").replace("\r\n", "\n").replace("\r", "\n")
    pattern = re.compile(
        r"(?m)^\s*(?:(?:\d+)\s*\n)?"
        r"(\d{1,2}:\d{2}:\d{2}[,.]\d{1,3})\s*-->\s*"
        r"(\d{1,2}:\d{2}:\d{2}[,.]\d{1,3})[^\n]*\n"
        r"(.*?)(?=\n\s*\n|\Z)",
        re.S,
    )
    def to_seconds(value: str) -> float:
        h, m, rest = value.replace(",", ".").split(":")
        sec, ms = rest.split(".")
        return int(h) * 3600 + int(m) * 60 + int(sec) + int(ms.ljust(3, "0")[:3]) / 1000

    cues = []
    for match in pattern.finditer(text):
        cue_text = clean_subtitle_text(match.group(3))
        start, end = to_seconds(match.group(1)), to_seconds(match.group(2))
        if cue_text and end > start:
            cues.append({"start": start, "end": end, "text": cue_text})
    if not cues:
        raise RuntimeError(f"Subtitle file has no valid non-empty cues: {path}")
    return cues


def translate_cues_to_sinhala(cues: list[dict[str, Any]], tokenizer: Any, translator: Any) -> list[dict[str, Any]]:
    translated: list[dict[str, Any]] = []
    batch_size = 12
    total = len(cues)
    for start_index in range(0, total, batch_size):
        batch = cues[start_index:start_index + batch_size]
        token_batch = [tokenizer.encode(cue["text"], out_type=str) for cue in batch]
        results = translator.translate_batch(
            token_batch,
            beam_size=TRANSLATION_BEAM_SIZE,
            max_batch_size=batch_size,
            max_decoding_length=192,
            length_penalty=1.0,
        )
        for original, result in zip(batch, results):
            hypothesis = result.hypotheses[0] if result.hypotheses else []
            target_text = clean_subtitle_text(tokenizer.decode(hypothesis))
            if not target_text:
                # Never create a blank VTT cue. Keep the English line as a last-resort fallback.
                target_text = original["text"]
            translated.append({
                "start": original["start"],
                "end": original["end"],
                "text": target_text,
            })
        done = min(total, start_index + len(batch))
        emit("progress", stage="Translating English subtitles to Sinhala",
             progress=65 + (done / max(1, total)) * 30,
             detail=f"Translated {done}/{total} subtitle cues")
    return translated


def generate_subtitles(media_path: Path, english_output: Path, sinhala_output: Path) -> None:
    if not media_path.is_file() or media_path.stat().st_size == 0:
        raise RuntimeError(f"Input media file is missing or empty: {media_path}")

    duration = get_duration(media_path)
    emit("progress", stage="Loading Whisper medium.en", progress=12,
         detail="English-only speech recognition on CPU")
    whisper = load_whisper_model()
    emit("progress", stage="Generating English subtitles", progress=15,
         detail="Transcribing audio with word-level timestamps")
    segments, info = whisper.transcribe(
        str(media_path),
        language="en",
        task="transcribe",
        beam_size=WHISPER_BEAM_SIZE,
        best_of=1,
        temperature=0.0,
        condition_on_previous_text=False,
        vad_filter=True,
        vad_parameters={"min_silence_duration_ms": 500},
        word_timestamps=True,
        without_timestamps=False,
    )

    cues: list[dict[str, Any]] = []
    for segment in segments:
        cues.extend(build_word_cues([segment], duration))
        if duration > 0:
            pct = min(60.0, 15.0 + (float(segment.end) / duration) * 45.0)
            emit("progress", stage="Generating English subtitles", progress=pct,
                 detail=f"Recognized audio through {int(segment.end)}s")

    # A second merge/overlap pass keeps cues in chronological order when segment fallbacks meet.
    cues.sort(key=lambda cue: cue["start"])
    for index in range(1, len(cues)):
        if cues[index]["start"] < cues[index - 1]["end"]:
            cut = (cues[index]["start"] + cues[index - 1]["end"]) / 2
            cues[index - 1]["end"] = max(cues[index - 1]["start"] + 0.08, cut)
            cues[index]["start"] = max(cues[index]["start"], cut)
    cues = [cue for cue in cues if cue["text"] and cue["end"] > cue["start"]]
    write_srt(cues, english_output)
    emit("progress", stage="English subtitles generated", progress=62,
         detail=f"{len(cues)} English cues; detected language: {getattr(info, 'language', 'en')}")

    emit("progress", stage="Loading English-to-Sinhala model", progress=63,
         detail="HPLT EN→SI v2.0 OPUS model")
    tokenizer, translator = load_translation_engine()
    sinhala_cues = translate_cues_to_sinhala(cues, tokenizer, translator)
    write_srt(sinhala_cues, sinhala_output)
    emit("complete", english=str(english_output), sinhala=str(sinhala_output),
         english_cues=len(cues), sinhala_cues=len(sinhala_cues))


def download_models() -> None:
    emit("progress", stage="Downloading Whisper medium.en", progress=1)
    whisper_dir = download_whisper_model()
    emit("progress", stage="Preparing HPLT Sinhala translation model", progress=50)
    translation_dir = ensure_hplt_ct2_model()
    # Load both models once to validate their format and CPU runtime compatibility.
    emit("progress", stage="Checking AI models", progress=95)
    whisper = load_whisper_model()
    tokenizer, translator = load_translation_engine()
    sample = translator.translate_batch(
        [tokenizer.encode("Hello. How are you?", out_type=str)],
        beam_size=2,
        max_decoding_length=64,
    )
    if not sample or not sample[0].hypotheses:
        raise RuntimeError("Sinhala translation model smoke test returned no output.")
    sample_text = clean_subtitle_text(tokenizer.decode(sample[0].hypotheses[0]))
    del whisper, translator, tokenizer
    emit("complete", whisper_model=str(whisper_dir),
         translation_model=str(translation_dir),
         sample_translation=sample_text)


def main() -> int:
    parser = argparse.ArgumentParser(description="TIPIZ subtitle AI")
    subparsers = parser.add_subparsers(dest="command", required=True)
    process_parser = subparsers.add_parser("process", help="Generate English and Sinhala SRT subtitles")
    process_parser.add_argument("--input", required=True, type=Path)
    process_parser.add_argument("--english-output", required=True, type=Path)
    process_parser.add_argument("--sinhala-output", required=True, type=Path)
    subparsers.add_parser("download-models", help="Download and validate the configured AI models")
    subparsers.add_parser("check", help="Check installed Python modules and local model files")
    args = parser.parse_args()
    try:
        if args.command == "process":
            generate_subtitles(args.input.resolve(), args.english_output.resolve(), args.sinhala_output.resolve())
        elif args.command == "download-models":
            download_models()
        elif args.command == "check":
            import faster_whisper  # noqa: F401
            import ctranslate2  # noqa: F401
            import sentencepiece  # noqa: F401
            emit("check", python=sys.version.split()[0],
                 whisper_model_ready=all((WHISPER_DIR / n).is_file() for n in ["config.json", "model.bin", "tokenizer.json", "vocabulary.txt"]),
                 translation_model_ready=(HPLT_CT2_DIR / "model.bin").is_file(),
                 whisper_dir=str(WHISPER_DIR), translation_dir=str(HPLT_CT2_DIR))
        return 0
    except Exception as exc:
        print(f"SUBTITLE_AI_ERROR: {type(exc).__name__}: {exc}", file=sys.stderr, flush=True)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
