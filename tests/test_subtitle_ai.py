import importlib.util
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('subtitle_ai', ROOT / 'subtitle_ai.py')
subtitle_ai = importlib.util.module_from_spec(spec)
spec.loader.exec_module(subtitle_ai)


class SubtitleAITests(unittest.TestCase):
    def test_timestamp_format(self):
        self.assertEqual(subtitle_ai.format_timestamp(61.234), '00:01:01,234')

    def test_word_cue_grouping_and_timing(self):
        segment = SimpleNamespace(
            start=0.0,
            end=2.0,
            text='Hello there, how are you?',
            words=[
                SimpleNamespace(start=0.0, end=0.35, word=' Hello'),
                SimpleNamespace(start=0.35, end=0.6, word=' there,'),
                SimpleNamespace(start=0.7, end=0.9, word=' how'),
                SimpleNamespace(start=0.9, end=1.1, word=' are'),
                SimpleNamespace(start=1.1, end=1.3, word=' you?'),
            ],
        )
        cues = subtitle_ai.build_word_cues([segment], 2.0)
        self.assertTrue(cues)
        self.assertEqual(cues[0]['text'], 'Hello there, how are you?')
        self.assertGreater(cues[0]['end'], cues[0]['start'])

    def test_parse_srt(self):
        content = (
            '1\n00:00:01,000 --> 00:00:02,500\nHello there.\n\n'
            '2\n00:00:03,000 --> 00:00:04,000\nHow are you?\n'
        )
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'test.srt'
            path.write_text(content, encoding='utf-8')
            cues = subtitle_ai.parse_srt(path)
        self.assertEqual(len(cues), 2)
        self.assertEqual(cues[1]['text'], 'How are you?')
        self.assertAlmostEqual(cues[0]['start'], 1.0)

    def test_empty_srt_is_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'empty.srt'
            path.write_text('   ', encoding='utf-8')
            with self.assertRaises(RuntimeError):
                subtitle_ai.parse_srt(path)


if __name__ == '__main__':
    unittest.main(verbosity=2)
