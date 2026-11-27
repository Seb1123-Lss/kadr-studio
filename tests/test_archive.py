import json
import os
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import archive
import server

class StorageFixture(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(json.dumps({"public":self.server.public}).encode())
    def do_POST(self):
        self.server.upload=self.rfile.read(int(self.headers["Content-Length"]))
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b'{}')
    def log_message(self,*_):pass

class ArchiveTests(unittest.TestCase):
    def test_private_copy_protocol_and_explicit_consent(self):
        fixture=HTTPServer(("127.0.0.1",0),StorageFixture)
        fixture.public=True
        t=threading.Thread(target=fixture.serve_forever,daemon=True)
        t.start()
        self.addCleanup(fixture.server_close)
        self.addCleanup(fixture.shutdown)
        env={"KADR_SUPABASE_URL":"http://127.0.0.1:"+str(fixture.server_port),
             "KADR_SUPABASE_SERVICE_ROLE":"test-only","KADR_SUPABASE_PRIVATE_BUCKET":"studio-test"}
        with tempfile.TemporaryDirectory() as tmp, patch.object(server,"DATA",Path(tmp)),patch.dict(os.environ,env):
            server.init()
            key=server.create_job({"op":"plan","params":{"prompt":"Próba"}})
            with self.assertRaises(ValueError): archive.prepare(server,{"id":key})
            self.assertEqual(archive.prepare(server,{"id":key,"confirm":True})["archive"]["status"],"waiting")
            out=Path(tmp)/"jobs"/key
            out.mkdir()
            data=b'{"title":"sample"}'
            (out/"plan.json").write_bytes(data)
            server.write("UPDATE jobs SET status='done',result=? WHERE id=?",(json.dumps({"files":["plan.json"]}),key))
            with self.assertRaises(ValueError):archive.store(server,key)
            fixture.public=False
            self.assertEqual(archive.store(server,key),f"kadr-studio/{key}/plan.json")
            self.assertEqual(fixture.upload,data)

if __name__=="__main__":unittest.main()
