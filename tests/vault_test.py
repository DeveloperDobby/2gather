import unittest, tempfile, threading, sys, json, http.client, sqlite3
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'pwa'))
from server import Server
class VaultTest(unittest.TestCase):
 def setUp(self):
  self.tmp=tempfile.TemporaryDirectory();self.s=Server(('127.0.0.1',0),str(Path(self.tmp.name)/'db'));self.t=threading.Thread(target=self.s.serve_forever,daemon=True);self.t.start()
 def tearDown(self):self.s.shutdown();self.s.server_close();self.t.join();self.tmp.cleanup()
 def req(self,path,data=None,cookie=None,origin=None):
  c=http.client.HTTPConnection('127.0.0.1',self.s.server_port,timeout=5);h={'Origin':origin or self.s.origin,'Content-Type':'application/json'}
  if cookie:h['Cookie']=cookie
  c.request('GET' if data is None else 'POST',path,None if data is None else json.dumps(data),h);r=c.getresponse();result=(r.status,json.loads(r.read()),r.getheader('Set-Cookie'));c.close();return result
 def register(self,name):
  status,_,cookie=self.req('/api/register',{'name':name,'password':'strong-test-password'});self.assertEqual(status,200);return cookie.split(';')[0]
 def test_access_and_revision(self):
  self.assertEqual(self.req('/api/vault')[0],401);a=self.register('alice');b=self.register('bob');self.assertEqual(self.req('/api/vault',{'vault':'opaque ciphertext','rev':0},a)[0],200);self.assertEqual(self.req('/api/vault',cookie=a)[1]['vault'],'opaque ciphertext');self.assertEqual(self.req('/api/vault',cookie=b)[1]['vault'],'');self.assertEqual(self.req('/api/vault',{'vault':'stale','rev':0},a)[0],409);self.assertEqual(self.req('/api/logout',{},a)[0],200);self.assertEqual(self.req('/api/vault',cookie=a)[0],401)
 def test_origin_password_and_session(self):
  self.assertEqual(self.req('/api/register',{'name':'alice','password':'strong-test-password'},origin='https://evil.example')[0],403);a=self.register('alice');self.assertEqual(self.req('/api/login',{'name':'alice','password':'wrong-password'})[0],401);self.assertEqual(self.req('/api/login',{'name':'alice','password':'strong-test-password'})[0],200)
  with sqlite3.connect(self.s.db) as db:self.assertNotIn('strong-test-password',str(db.execute('SELECT * FROM users').fetchall()))
if __name__=='__main__':unittest.main()
