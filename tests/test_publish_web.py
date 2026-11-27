"""Release activation survives interrupted and concurrent Windows publishes."""
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import publish_web


class PublicationTest(unittest.TestCase):
    def test_interruption_retry_and_reuse(self):
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            runtime = base / "runtime"
            current = base / "build" / ".next"
            standalone = current / "standalone"
            (standalone / ".next").mkdir(parents=True)
            (current / "static").mkdir()
            (standalone / "server.js").write_text("server", encoding="utf-8")
            (current / "static" / "test.js").write_text("asset", encoding="utf-8")
            real_copy = publish_web.copy_tree

            def build(version):
                (current / "BUILD_ID").write_text(version, encoding="utf-8")
                (standalone / ".next" / "BUILD_ID").write_text(version, encoding="utf-8")

            def interrupt(source, destination):
                if source == current / "static":
                    raise OSError("interrupted before copying static files")
                real_copy(source, destination)

            build("previous")
            publish_web.publish(current.parent, runtime)
            build("next")
            with patch.object(publish_web, "copy_tree", side_effect=interrupt):
                with self.assertRaises(OSError):
                    publish_web.publish(current.parent, runtime)
            self.assertEqual((runtime / "CURRENT").read_text(), "previous")
            self.assertFalse((runtime / "releases" / "next" / ".complete").exists())
            publish_web.publish(current.parent, runtime)
            self.assertEqual((runtime / "CURRENT").read_text(), "next")
            self.assertEqual((runtime / "releases" / "next" / ".complete").read_text(), "next")
            with patch.object(publish_web, "copy_tree", side_effect=AssertionError("duplicate copy")):
                publish_web.publish(current.parent, runtime)
            with publish_web.publication_lock(runtime), self.assertRaises(RuntimeError):
                publish_web.publish(current.parent, runtime)


if __name__ == "__main__":
    unittest.main()
