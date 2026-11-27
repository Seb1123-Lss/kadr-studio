"""Queue, disk, cloud consent and recovery checks in an isolated library."""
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
import cloud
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

    def test_quota_and_single_consent_never_call_provider(self):
        p={"provider":"flux","prompt":"Kamienna wieża","width":512,"height":512}
        q=cloud.quote("txt2img",p,{})
        self.assertEqual(q["usd"],.04)
        with self.assertRaises(ValueError):cloud.authorize("txt2img",p,{})
        p.update(quote=q["quote"],consent=True)
        with patch.dict(os.environ,{"FAL_KEY":"local-test-placeholder"}):
            with self.assertRaises(ValueError):cloud.authorize("txt2img",{**p,"prompt":"Inny opis"},{})
            first=server.create_job({"op":"txt2img","params":p})
            second=server.create_job({"op":"txt2img","params":p,"request_id":str(uuid.uuid4())})
            self.assertEqual(first,second)
        with patch.dict(os.environ,{"FAL_KEY":""}):
            with self.assertRaises(ValueError):cloud.authorize("txt2img",p,{})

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
