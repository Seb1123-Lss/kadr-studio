"""The provider HTTP boundary is mocked. FFmpeg, file I/O and receipts are real."""
import base64
import json
import os
import subprocess
import sys
import tempfile
import unittest
import wave
from pathlib import Path
from unittest.mock import patch

import imageio_ffmpeg
from PIL import Image

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import cloud


class SyncChainTests(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.folder=Path(tmp.name)
        self.source=self.folder/'portrait.png'
        Image.new('RGB',(160,240),'#4d7763').save(self.source)
        self.calls=[]
        self.audio=self.folder/'source.mp3'
        self.make_sound(.6)
        network=patch.object(cloud,'request',side_effect=self.provider_http)
        network.start()
        self.addCleanup(network.stop)
        env=patch.dict(os.environ,{'FAL_KEY':'offline-test-key','KADR_SYNC_USD_PER_SECOND':'0.02',
                   'KADR_FAL_VOICE_USD_PER_1000':'0.08','KADR_FAL_VOICE':'Rachel'})
        env.start()
        self.addCleanup(env.stop)

    def make_sound(self,length):
        subprocess.run([imageio_ffmpeg.get_ffmpeg_exe(),'-y','-v','error','-f','lavfi','-i',
                       f'sine=frequency=430:sample_rate=22050:duration={length}','-ac','1',str(self.audio)],
                       check=True,capture_output=True,timeout=30)

    def provider_http(self,url,payload,headers,*args,**kwargs):
        if url.startswith('https://queue.fal.run/'):
            self.assertEqual(headers['Authorization'],'Key offline-test-key')
            if payload is not None:
                role='tts' if '/tts/' in url else 'lips'
                self.assertIn(url,('https://queue.fal.run/fal-ai/sync-lipsync/v2',
                    'https://queue.fal.run/fal-ai/elevenlabs/tts/multilingual-v2'))
                self.calls.append((role,payload))
                prefix='https://queue.fal.run/test/'+role
                return json.dumps({'request_id':role,'status_url':prefix+'/status',
                                   'response_url':prefix+'/result'}).encode()
            if url.endswith('/status'):
                return b'{"status":"COMPLETED"}'
            if url.endswith('/tts/result'):
                return b'{"audio":{"url":"https://example.invalid/voice.mp3"}}'
            if url.endswith('/lips/result'):
                return b'{"video":{"url":"https://example.invalid/avatar.mp4"}}'
        if url=='https://example.invalid/voice.mp3':
            return self.audio.read_bytes()
        if url=='https://example.invalid/avatar.mp4':
            return (self.folder/'portret-wejsciowy.mp4').read_bytes()
        self.fail('Unexpected provider request: '+url)

    def run_chain(self,files,**p):
        params={'provider':'sync','seconds':2,**p}
        offer=cloud.quote('avatar',params,files)
        params.update(quote=offer['quote'],consent=True)
        cloud.authorize('avatar',params,files)
        result=cloud.run('avatar',params,files,self.folder,lambda _pct,_msg:None)
        self.assertEqual(result['estimated_usd'],offer['usd'])
        return result

    def test_polish_text_generates_two_receipts_and_resumes(self):
        files={'image':str(self.source)}
        message='Krótka próba głosu.'
        result=self.run_chain(files,text=message)
        self.assertEqual([name for name,_ in self.calls],['tts','lips'])
        self.assertEqual(self.calls[0][1]['text'],message)
        self.assertEqual(result['request_ids'],['tts','lips'])
        for file,ident in [('zlecenie-glosu.json','tts'),('zlecenie-dostawcy.json','lips')]:
            receipt=json.loads((self.folder/file).read_text('utf8'))
            self.assertEqual(receipt['request_id'],ident)
        sync=self.calls[1][1]
        self.assertEqual(sync['sync_mode'],'cut_off')
        for field,name in [('video_url','portret-wejsciowy.mp4'),('audio_url','dialog.wav')]:
            encoded=sync[field].split(';base64,',1)[1]
            self.assertEqual(base64.b64decode(encoded,validate=True),(self.folder/name).read_bytes())
        reader=imageio_ffmpeg.read_frames(str(self.folder/'portret-wejsciowy.mp4'))
        try:
            info=next(reader)
            self.assertEqual(info['size'],(512,512))
            self.assertEqual(info['fps'],25)
            count=sum(1 for _ in reader)
        finally:
            reader.close()
        self.assertIn(count,(15,16))
        self.run_chain(files,text=message)
        self.assertEqual(len(self.calls),2)

    def test_uploaded_audio_skips_tts(self):
        result=self.run_chain({'image':str(self.source),'audio':str(self.audio)})
        self.assertEqual(result['request_ids'],['lips'])
        self.assertEqual([name for name,_ in self.calls],['lips'])
        self.assertFalse((self.folder/'zlecenie-glosu.json').exists())
        with wave.open(str(self.folder/'dialog.wav'),'rb') as pcm:
            self.assertEqual((pcm.getframerate(),pcm.getnchannels()),(16000,1))
            self.assertAlmostEqual(pcm.getnframes()/16000,.60,places=2)

    def test_overlong_audio_never_submits_sync(self):
        self.make_sound(2.05)
        with self.assertRaisesRegex(ValueError,'przekracza'):
            self.run_chain({'image':str(self.source),'audio':str(self.audio)},seconds=1)
        self.assertEqual(self.calls,[])
        self.assertFalse((self.folder/'zlecenie-dostawcy.json').exists())


if __name__=='__main__':
    unittest.main()
