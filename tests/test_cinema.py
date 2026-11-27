"""Small real renders, including a plan reopened without its original uploads."""
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import imageio_ffmpeg
import numpy as np
from PIL import Image, ImageDraw

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import cinema
from neural_video import rife_path


class CinemaTests(unittest.TestCase):
    def setUp(self):
        storage = tempfile.TemporaryDirectory()
        self.addCleanup(storage.cleanup)
        self.root = Path(storage.name)
        changed = patch.dict(os.environ, {'KADR_DATA':str(self.root)})
        changed.start()
        self.addCleanup(changed.stop)
        self.guides = {}
        for index, role in enumerate(('image','last')):
            pic = Image.new('RGB', (192,128), '#16292c')
            brush = ImageDraw.Draw(pic)
            brush.ellipse((42+14*index,40,90+14*index,88),fill='#f4cb5d')
            file = self.root/(role+'.png')
            pic.save(file)
            self.guides[role] = str(file)

    def render(self, op, params, files, name):
        return cinema.run(op, params, files, self.root/name, lambda _p,_s: None)

    def test_anchors_and_frame_count(self):
        params = dict(seconds=1, width=192, height=128, camera='pan_right')
        result = self.render('video',params,self.guides,'video')
        reader = imageio_ffmpeg.read_frames(result['files'][0])
        meta = next(reader)
        frames = list(reader)
        self.assertEqual(len(frames), 24)
        self.assertEqual(meta['fps'], 24)
        for idx,role in ((0,'image'),(-1,'last')):
            decoded = np.frombuffer(frames[idx],np.uint8).astype(float)
            with Image.open(self.guides[role]) as im:
                target = np.asarray(im).astype(float).reshape(-1)
            self.assertLess(np.abs(decoded-target).mean(), 3)

    def test_plan_reopen_mix_and_single_camera_retake(self):
        plan = dict(title='Światło',width=192,height=128,music_brief='Spokojny puls',shots=[
            dict(prompt='Początek',narration='Światło.',seconds=1,source='image',camera='static'),
            dict(prompt='Ruch punktu',narration='Ruch.',seconds=1,source='last',camera='zoom_in')])
        original=self.render('plan',{'plan':plan,'seed':81},self.guides,'plan')['plan']
        original['shots'][1]['camera']='pan_left'
        result=self.render('copilot',{'plan':original,'voice':False}, {},'export')
        revised=result['plan']
        self.assertEqual(revised['seed'],81)
        self.assertTrue(revised['shots'][0]['clip_reused'])
        self.assertFalse(revised['shots'][1]['clip_reused'])
        self.assertEqual(revised['total_frames'],48)
        self.assertEqual(revised['audio_tracks'],['music'])
        self.assertTrue(revised['subtitles'])
        self.assertTrue(all(Path(f).is_file() for f in result['files']))
        cinema._ff('-i',result['files'][0],'-map','0:v:0','-map','0:a:0','-f','null','-')
        extracted=self.root/'subs.srt'
        cinema._ff('-i',result['files'][0],'-map','0:s:0',extracted)
        self.assertIn('Światło.',extracted.read_text(encoding='utf-8-sig'))

    @unittest.skipUnless(rife_path().is_file(),'Opcjonalny model RIFE jest niedostępny.')
    def test_local_rife(self):
        result = self.render('video',dict(video_engine='rife',seconds=1,width=192,height=128,camera='static'),
                             self.guides,'rife')
        self.assertEqual(imageio_ffmpeg.count_frames_and_secs(result['files'][0])[0],24)
        self.assertIn('RIFE',result['engine'])

    def test_invalid_plan_is_reported(self):
        with self.assertRaisesRegex(ValueError,'listy'):
            self.render('plan',{'plan':{'shots':[]}}, {}, 'invalid')
        self.assertFalse((self.root/'invalid'/'film.mp4').exists())

    def test_plan_cache_references_are_content_ids(self):
        # A hand-edited imported plan may contain a filename instead of an ID.
        # Only the uploaded source can become the actual frame in this case.
        outside = self.root/'other.png'
        Image.new('RGB',(192,128),'#ff0000').save(outside)
        plan = {'master_key':str(outside),'shots':[{'prompt':'Oryginał','source':'image',
                'seconds':1,'asset_key':str(outside),'base_asset_key':str(outside)}],
                'width':192,'height':128}
        result=self.render('plan',{'plan':plan},self.guides,'validated')
        row=result['plan']['shots'][0]
        self.assertRegex(row['asset_key'],r'^[0-9a-f]{64}$')
        with Image.open(self.root/'validated'/'kadr-01.png') as actual, Image.open(self.guides['image']) as expected:
            self.assertTrue(np.array_equal(np.asarray(actual),np.asarray(expected)))


if __name__=='__main__':
    unittest.main()
