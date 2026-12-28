"""Run the release syntax and engine-only checks with JavaScriptCore on Linux or macOS."""
import ctypes as c
from pathlib import Path
import sys
import unittest

ROOT=Path(__file__).resolve().parents[1]
P=c.c_void_p
try:
    jsc=c.CDLL('/System/Library/Frameworks/JavaScriptCore.framework/JavaScriptCore' if sys.platform=='darwin'
               else 'libjavascriptcoregtk-4.1.so.0')
except OSError:
    jsc=None


def function(name,returns,*args):
    fn=getattr(jsc,name)
    fn.restype=returns
    fn.argtypes=args
    return fn


@unittest.skipUnless(jsc,'JavaScriptCore runtime not installed')
class JavaScriptCore(unittest.TestCase):
    def evaluate(self,body,run=False):
        context=function('JSGlobalContextCreate',P,P)(None)
        source=function('JSStringCreateWithUTF8CString',P,c.c_char_p)(body.encode())
        exception=P()
        try:
            valid=function('JSCheckScriptSyntax',c.c_bool,P,P,P,c.c_int,c.POINTER(P))
            self.assertTrue(valid(context,source,None,1,c.byref(exception)))
            if run:
                evaluate=function('JSEvaluateScript',P,P,P,P,P,c.c_int,c.POINTER(P))
                value=evaluate(context,source,None,None,1,c.byref(exception))
                self.assertTrue(value and not exception.value)
                self.assertTrue(function('JSValueToBoolean',c.c_bool,P,P)(context,value))
        finally:
            function('JSStringRelease',None,P)(source)
            function('JSGlobalContextRelease',None,P)(context)

    def test_release_syntax(self):
        for path in [*sorted((ROOT/'dist').glob('*/*.js')),ROOT/'dist/2gather.user.js',ROOT/'pwa/app.js',ROOT/'pwa/sw.js']:
            with self.subTest(file=path.name):self.evaluate(path.read_text())
        pilot=next((ROOT/'dist').glob('2gather-pilot-*.html')).read_text()
        self.evaluate(pilot.split('<script>')[1].split('</script>')[0])

    def engine(self,body):
        source='const finite=Number.isFinite;\n'+'\n'.join((ROOT/('src/'+s+'.js')).read_text() for s in ['watch','features','sync'])
        self.evaluate(source+'\n(function(){\n'+body+'\n})();',True)

    def test_vod_seek_and_ad_safety(self):
        self.engine('''
            const local={time:1,live:false,playing:true,duration:90,ranges:[[0,90]],contentId:'nf:123'};
            const d={...local,time:32,rate:1};
            return planSync(local,d,250).seek===32.25 &&
              !!planSync(local,{...d,ad:true},0).error &&
              playbackIssue(local,{...d,duration:120})==='edition' &&
              playbackIssue(null,d,21000)==='unavailable';
        ''')

    def test_metrics_and_tap_prompt(self):
        self.engine('''
            const x=new SessionMetrics('rooms'),s={contentId:'nf:123',playing:true};
            for(let i=0;i<75;i++)x.capture(s,s,{drift:.149},1000*(i+1));
            return x.report().summary.steady.n===70 && x.report().summary.steady.medianMs===149 &&
              !x.exportData('KR-JP','safari').includes('nf:123') &&
              playbackIssue({...s,needsGesture:true},s)==='gesture';
        ''')


if __name__=='__main__':unittest.main(verbosity=2)
