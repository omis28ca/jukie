"""Analyze one audio file for a future Party DJ; writes one JSON object to stdout."""

import argparse
import json
import math
import subprocess
import sys

import numpy as np
from essentia.standard import Danceability, KeyExtractor, MonoLoader, RhythmExtractor2013


SAMPLE_RATE = 44100
MIN_SECONDS = 10
MAX_SECONDS = 20 * 60


def analyze(path, ffprobe):
    try:
        probe = subprocess.run(
            [ffprobe, "-v", "error", "-show_entries", "format=duration",
             "-of", "json", "-i", path],
            capture_output=True, text=True, timeout=30, check=True,
        )
        duration_hint = float(json.loads(probe.stdout)["format"]["duration"])
    except (OSError, subprocess.SubprocessError, KeyError, ValueError, TypeError) as error:
        raise ValueError(f"Unable to determine audio duration: {error}") from error
    if not math.isfinite(duration_hint) or not MIN_SECONDS <= duration_hint <= MAX_SECONDS:
        raise ValueError(f"Audio must be between {MIN_SECONDS} and {MAX_SECONDS} seconds")

    audio = MonoLoader(filename=path, sampleRate=SAMPLE_RATE)()
    duration = len(audio) / SAMPLE_RATE
    if not MIN_SECONDS <= duration <= MAX_SECONDS:
        raise ValueError(f"Audio must be between {MIN_SECONDS} and {MAX_SECONDS} seconds")

    rms = float(np.sqrt(np.mean(np.square(audio, dtype=np.float64))))
    if not math.isfinite(rms) or rms < 1e-5:
        raise ValueError("Audio is silent or invalid")

    bpm, ticks, confidence, _, _ = RhythmExtractor2013(method="multifeature")(audio)
    key, scale, strength = KeyExtractor(sampleRate=SAMPLE_RATE)(audio)
    danceability, _ = Danceability(sampleRate=SAMPLE_RATE)(audio)
    numbers = [float(bpm), float(confidence), float(strength), float(danceability)]
    beats = [float(tick) for tick in ticks]
    if not all(math.isfinite(value) for value in numbers + beats):
        raise ValueError("Analysis returned non-finite values")

    return {
        "version": 2,
        "durationSeconds": duration,
        "bpm": float(bpm),
        "beatSeconds": beats,
        "beatConfidence": float(confidence),
        "key": key,
        "scale": scale,
        "keyStrength": float(strength),
        "danceability": float(danceability),
        "rms": rms,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("path", help="Path to a local audio file")
    parser.add_argument("--ffprobe", default="ffprobe", help="Path to ffprobe")
    args = parser.parse_args()
    try:
        result = analyze(args.path, args.ffprobe)
    except (ValueError, RuntimeError) as error:
        print(f"Audio analysis failed: {error}", file=sys.stderr)
        return 1
    print(json.dumps(result, allow_nan=False, separators=(",", ":")))
    return 0


if __name__ == "__main__":
    sys.exit(main())
