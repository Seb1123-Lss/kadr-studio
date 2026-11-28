"""Legacy cloud calls and HTTP clients cannot start paid work in the local studio."""
import http.client
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import cloud
import server


class FreeGenerationTests(unittest.TestCase):
    def test_legacy_cloud_adapter_fails_closed(self):
        with patch.dict(os.environ, {"FAL_KEY": "test", "OPENAI_API_KEY": "test", "ELEVENLABS_API_KEY": "test"}):
            self.assertEqual(cloud.providers(), {})
            params = {"provider": "sync", "consent": True, "quote": "saved-quote"}
            with self.assertRaisesRegex(ValueError, "lokalnych"):
                cloud.quote("avatar", params, {})
            with self.assertRaisesRegex(ValueError, "lokalnych"):
                cloud.authorize("avatar", params, {})
            with self.assertRaisesRegex(ValueError, "lokalnych"):
                cloud.run("avatar", params, {}, Path("."), lambda *_: None)

    def test_existing_clients_cannot_resume_or_quote_paid_jobs(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(server, "DATA", Path(tmp)):
            server.init()
            key = server.create_job({"op": "voice", "params": {"text": "Test"}})
            server.write("UPDATE jobs SET status='interrupted',params=? WHERE id=?",
                         (json.dumps({"provider": "fal_voice"}), key))
            folder = Path(tmp, "jobs", key)
            folder.mkdir()
            (folder / "zlecenie-dostawcy.json").write_text("{}", encoding="utf-8")
            self.assertFalse(server.get_job(key)["can_resume"])

            with server.ThreadingHTTPServer(("127.0.0.1", 0), server.Handler) as httpd:
                th = threading.Thread(target=httpd.serve_forever, daemon=True)
                th.start()
                client = http.client.HTTPConnection("127.0.0.1", httpd.server_port)
                try:
                    for path in ("/api/quote", f"/api/jobs/{key}/resume", f"/api/jobs/{key}/retry"):
                        with self.subTest(path=path):
                            client.request("POST", path, body=b"{}", headers={"X-Kadr-Request": "studio"})
                            response = client.getresponse()
                            self.assertIn(response.status, (400, 403))
                            self.assertIn("lokalnych", json.loads(response.read())["error"])
                    self.assertEqual(server.get_job(key)["status"], "interrupted")
                finally:
                    client.close()
                    httpd.shutdown()
                    th.join()


if __name__ == "__main__":
    unittest.main()
