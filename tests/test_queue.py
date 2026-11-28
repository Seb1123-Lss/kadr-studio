"""Queue, disk, local providers and recovery checks in an isolated library."""
import concurrent.futures
import json
import os
import sys
import tempfile
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import director
import server

class QueueTests(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.patch=patch.object(server,"DATA",Path(tmp.name))
        self.patch.start()
        self.addCleanup(self.patch.stop)
        server.init()

    def test_concurrent_duplicate_submission(self):
        body={"op":"voice","params":{"text":"Próba"},"request_id":str(uuid.uuid4())}
        with concurrent.futures.ThreadPoolExecutor(max_workers=5) as pool:
            jobs=list(pool.map(server.create_job,[body]*9))
        self.assertEqual(len(set(jobs)),1)
        with self.assertRaises(ValueError):
            server.create_job({**body,"params":{"text":"Inny klip"}})

    def test_recover_interrupted_and_retain_queued(self):
        first=server.create_job({"op":"voice","params":{"text":"Pierwsze zadanie."}})
        second=server.create_job({"op":"voice","params":{"text":"Drugie zadanie."}})
        server.write("UPDATE jobs SET status='running' WHERE id=?",(first,))
        server.init()
        self.assertEqual(server.get_job(first)["status"],"interrupted")
        self.assertEqual(server.get_job(second)["status"],"queued")

    def test_no_path_inputs_or_unknown_op(self):
        for body in [{"op":"inpaint","inputs":{"image":"D:/obraz.png"}},{"op":"run"},
                     {"op":"motion","inputs":{}},{"op":"plan","params":{"destination":"C:/"}}]:
            with self.subTest(body=body),self.assertRaises(ValueError):
                server.create_job(body)

    def test_only_local_jobs_can_enter_the_queue(self):
        providers = ("flux", "kling", "gpt", "eleven", "fal_voice", "fal_mask", "portrait", "sync", "unknown")
        with patch.dict(os.environ, {"FAL_KEY":"configured", "OPENAI_API_KEY":"configured"}):
            for provider in providers:
                params = {"provider":provider, "consent":True, "quote":"old", "prompt":"Test"}
                with self.subTest(provider=provider), self.assertRaisesRegex(ValueError,"lokalnych"):
                    server.create_job({"op":"txt2img", "params":params})
        self.assertEqual(server.rows("SELECT id FROM jobs"), [])

    def test_existing_paid_job_stops_before_dispatch(self):
        key = server.create_job({"op":"txt2img", "params":{"prompt":"Test"}})
        server.write("UPDATE jobs SET params=? WHERE id=?",
                     (json.dumps({"provider":"flux", "consent":True}), key))
        with self.assertRaisesRegex(ValueError,"lokalnych"):
            server.execute(key)
        self.assertFalse((server.DATA/"jobs"/key).exists())

    def test_editor_order_and_duration(self):
        p={"prompt":"Zrób 15-sekundową reklamę butów sportowych na TikToka."}
        plan=director.rules(p)
        self.assertEqual((plan["width"],plan["height"]),(360,640))
        self.assertEqual([r["seconds"] for r in plan["shots"]],[5,5,5])
        self.assertEqual(plan["intent"],"reklama")
        changed=director.revise(plan,"Zmień tło w 2. scenie na las")["plan"]
        self.assertEqual([i for i,(a,b) in enumerate(zip(plan["shots"],changed["shots"]),1) if a!=b],[2])
        self.assertNotIn("revision",plan["shots"][1])

if __name__=="__main__":unittest.main()
