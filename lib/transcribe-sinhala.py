#!/usr/bin/env python3
"""Transcribe a Sinhala voice recording with Whisper (faster-whisper).

Usage: python3 transcribe-sinhala.py <audio.wav> [--model <name>]

Tries, in order:
  1. Aadhil96/whisper-small-sinhala (Sinhala fine-tune, ~16% WER)
  2. openai whisper-small (base model, Sinhala supported but weaker)
Prints JSON to stdout: {"text": "...", "language": "si", "model": "<used>"}.
On failure prints {"error": "..."} to stdout and exits non-zero.
The caller (Node) treats any failure as "transcription unavailable" and
forwards the voice note without a transcript — the screener never blocks
on transcription.
"""
import json
import sys


def main():
    if len(sys.argv) < 2:
        print(json.dumps({"error": "usage: transcribe-sinhala.py <audio.wav>"}))
        return 2
    audio = sys.argv[1]
    preferred = None
    if "--model" in sys.argv:
        preferred = sys.argv[sys.argv.index("--model") + 1]

    try:
        from faster_whisper import WhisperModel
    except ImportError as e:
        print(json.dumps({"error": f"faster-whisper not installed: {e}"}))
        return 3

    candidates = []
    if preferred:
        candidates.append(preferred)
    candidates += ["Aadhil96/whisper-small-sinhala", "small"]

    last_err = None
    for name in candidates:
        try:
            model = WhisperModel(name, device="cpu", compute_type="int8")
            segments, info = model.transcribe(audio, language="si", beam_size=1)
            text = "".join(s.text for s in segments).strip()
            print(json.dumps({
                "text": text,
                "language": getattr(info, "language", "si"),
                "model": name,
            }, ensure_ascii=False))
            return 0
        except Exception as e:  # noqa: BLE001 - try next candidate
            last_err = f"{name}: {e}"
            continue

    print(json.dumps({"error": f"all models failed: {last_err}"}))
    return 4


if __name__ == "__main__":
    sys.exit(main())
