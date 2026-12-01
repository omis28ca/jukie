import json
import math
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
import unittest
import wave


ANALYZER = Path(__file__).resolve().parents[1] / "src" / "dj" / "analyze.py"
SAMPLE_RATE = 44100


def write_audio(path, *, bpm=None, seconds=30):
    with wave.open(str(path), "wb") as stream:
        stream.setparams((1, 2, SAMPLE_RATE, 0, "NONE", "not compressed"))
        period = round(60 * SAMPLE_RATE / bpm) if bpm else None
        for start in range(0, SAMPLE_RATE * seconds, SAMPLE_RATE):
            samples = []
            for index in range(start, start + SAMPLE_RATE):
                position = index % period if period else 1000
                sample = int(20000 * math.sin(2 * math.pi * 1000 * position / SAMPLE_RATE)
                             * math.exp(-position / 200)) if position < 800 else 0
                samples.append(sample)
            stream.writeframes(struct.pack(f"<{len(samples)}h", *samples))


class AnalysisTest(unittest.TestCase):
    def run_analyzer(self, path):
        return subprocess.run([sys.executable, str(ANALYZER), str(path)], capture_output=True, text=True)

    def test_detects_tempo_and_returns_beat_positions(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "clicks.wav"
            write_audio(path, bpm=128)
            result = self.run_analyzer(path)
            self.assertEqual(result.returncode, 0, result.stderr)
            data = json.loads(result.stdout)
            self.assertAlmostEqual(data["bpm"], 128, delta=3)
            self.assertGreater(len(data["beatSeconds"]), 30)
            self.assertTrue(all(0 <= beat <= 30 for beat in data["beatSeconds"]))
            self.assertEqual(data["durationSeconds"], 30)
            self.assertEqual(data["version"], 2)
            self.assertTrue(math.isfinite(data["danceability"]))

    def test_rejects_silence_and_missing_audio(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "silence.wav"
            write_audio(path, seconds=10)
            result = self.run_analyzer(path)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("silent", result.stderr)
            self.assertNotEqual(self.run_analyzer(Path(directory) / "missing.wav").returncode, 0)

    def test_rejects_short_audio(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "short.wav"
            write_audio(path, bpm=100, seconds=2)
            result = self.run_analyzer(path)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("between 10 and 1200 seconds", result.stderr)


if __name__ == "__main__":
    unittest.main()
