"""Pixel-preservation, reference fusion, and real SDXS decoder regression tests."""
import os
from pathlib import Path
import sys
import tempfile
import unittest

import numpy as np
from PIL import Image

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import images_engine as engine

class ImageTests(unittest.TestCase):
    def setUp(self):
        temp=tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path=Path(temp.name)
        self.source=self.path/"source.png"
        pixels=np.zeros((128,192,3),np.uint8)
        pixels[:,:,1]=np.arange(192)[None,:]
        pixels[28:105,45:99,0]=235
        Image.fromarray(pixels).save(self.source)

    def test_invalid_mask(self):
        bad=self.path/"mask.png"
        Image.new("L",(192,128),0).save(bad)
        with self.assertRaisesRegex(ValueError,"czarna"):
            engine.run("inpaint",{"prompt":"flower"},{"image":self.source,"mask":bad},self.path,lambda *_:None)
        Image.new("L",(64,64),255).save(bad)
        with self.assertRaisesRegex(ValueError,"wymiary"):
            engine.run("inpaint",{"prompt":"flower"},{"image":self.source,"mask":bad},self.path,lambda *_:None)

    @unittest.skipUnless(os.getenv("KADR_IMAGE_ACCEPTANCE")=="1","Ustaw KADR_IMAGE_ACCEPTANCE=1, aby wykonać 5 lokalnych generacji CPU.")
    def test_real_workflow(self):
        self.assertTrue(engine.cpu_ready())
        mask=np.zeros((128,192),np.uint8); mask[15:110,35:130]=255
        m=self.path/"mask.png"; Image.fromarray(mask).save(m)
        def render(op, files, **settings):
            p=dict(prompt="a blue house by a lake",language="en",seed=12,**settings)
            result=engine.run(op,p,files,self.path,lambda *_:None)
            file=Path(result["files"][0])
            with Image.open(file) as image:
                array=np.array(image)
            self.assertGreater(array.std(),5)
            return file,array
        ref,img=render("txt2img",{})
        self.assertEqual(img.shape,(512,512,3))
        original=np.asarray(Image.open(self.source))
        for op in ("fusion","style"):
            _,img=render(op,{"image":self.source,"reference":ref})
            self.assertEqual(img.shape,original.shape)
            self.assertGreater(np.abs(img.astype(float)-original).mean(),1.0)
        _,img=render("inpaint",{"image":self.source,"mask":m})
        self.assertTrue(np.array_equal(img[mask==0],original[mask==0]))
        self.assertGreater(np.abs(img[mask==255].astype(float)-original[mask==255]).mean(),1.0)
        _,img=render("outpaint",{"image":self.source},expand_percent=25)
        self.assertTrue(np.array_equal(img[32:-32,48:-48],original))

if __name__=="__main__":
    unittest.main()
