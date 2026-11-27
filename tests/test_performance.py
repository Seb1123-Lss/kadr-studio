"""Acceptance tests for our real CPU operations. Optional fixtures are explicit local inputs."""
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest

import imageio_ffmpeg
import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import performance

class PerformanceTests(unittest.TestCase):
    def setUp(self):
        stage=tempfile.TemporaryDirectory()
        self.addCleanup(stage.cleanup)
        self.stage=Path(stage.name)

    def decode(self, path, audio=False):
        decoded=subprocess.run([imageio_ffmpeg.get_ffmpeg_exe(),"-nostdin","-hide_banner","-i",str(path),
                                "-an","-vf","scale=96:96","-threads","1","-pix_fmt","rgb24","-f","rawvideo","pipe:1"],
                               capture_output=True,timeout=45,check=True)
        header=decoded.stderr.split(b"Stream mapping:",1)[0]
        self.assertRegex(header,rb"Video:\s+h264\b")
        frame_rate=re.search(rb"\b(\d+(?:\.\d+)?) fps\b",header)
        self.assertIsNotNone(frame_rate)
        fps=float(frame_rate[1])
        self.assertEqual(fps,performance.FPS)
        arrays=np.frombuffer(decoded.stdout,dtype=np.uint8).reshape(-1,96,96,3)
        self.assertGreater(len(arrays),1)
        self.assertTrue(any(np.abs(arrays[0].astype(np.int16)-a).mean()>.03 for a in arrays[1:]))
        if audio:
            self.assertRegex(header,rb"Audio:\s+aac\b")
            data=subprocess.check_output([imageio_ffmpeg.get_ffmpeg_exe(),"-v","error","-i",str(path),
                                         "-vn","-ar","16000","-ac","1","-f","s16le","pipe:1"])
            pcm=np.frombuffer(data,dtype="<i2").astype(np.float32)
            self.assertGreater(np.sqrt(np.mean(pcm**2)),20)
            self.assertLess(abs(len(pcm)/16000-len(arrays)/fps),.20)
        return len(arrays)

    def test_missing_inputs_and_invalid_pose(self):
        with self.assertRaises(ValueError):
            performance.run("motion",{}, {},self.stage,lambda *_:None)
        blank=self.stage/"empty.png"
        Image.new("RGB",(192,192)).save(blank)
        if (performance.model_dir()/performance.POSE).is_file():
            with self.assertRaisesRegex(ValueError,"sylwetki"):
                performance.run("motion",{}, {"image":blank,"video":self.stage/"unused.mp4"},self.stage,lambda *_:None)
        self.assertFalse((self.stage/"ruch-postaci.mp4").exists())

    @unittest.skipUnless(os.getenv("KADR_TEST_BODY") and os.getenv("KADR_TEST_DRIVER"),"Podaj KADR_TEST_BODY i KADR_TEST_DRIVER.")
    def test_pose_transfer(self):
        result=performance.run("motion",{}, {"image":os.environ["KADR_TEST_BODY"],"video":os.environ["KADR_TEST_DRIVER"]},
                               self.stage,lambda *_:None)
        frames=self.decode(result["files"][0])
        self.assertEqual(frames,result["frames"])
        self.assertGreaterEqual(result["tracked_frames"],frames*.5)

    @unittest.skipUnless(os.getenv("KADR_TEST_FACE"),"Podaj KADR_TEST_FACE.")
    def test_polish_tts_and_audio_upload(self):
        photo=os.environ["KADR_TEST_FACE"]
        text="Słyszysz mój głos? To próba."
        output=performance.run("avatar",{"text":text},{"image":photo},self.stage/"tts",lambda *_:None)
        self.assertEqual(self.decode(output["files"][0],True),output["frames"])
        wav=self.stage/"speech.wav"
        performance.speak(text,wav)
        output=performance.run("avatar",{},{"image":photo,"audio":wav},self.stage/"audio",lambda *_:None)
        self.assertEqual(self.decode(output["files"][0],True),output["frames"])

if __name__=="__main__":
    unittest.main()
