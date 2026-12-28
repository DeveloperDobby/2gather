"""Exercise the packaged Linux service command on loopback with temporary credentials."""
import configparser
import hashlib
import ipaddress
import pathlib
import shlex
import subprocess
import tempfile
import socket
import ssl
import sys
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1] / 'relay'


class ServiceTest(unittest.TestCase):
    def test_packaged_command(self):
        config = configparser.ConfigParser(strict=False, interpolation=None)
        config.read(ROOT / '2gather-relay.service')
        cmd = shlex.split(config['Service']['ExecStart'])
        self.assertEqual(cmd[:4],['/usr/bin/python3','-I','-B','/opt/2gather-relay/server.py'])
        with tempfile.TemporaryDirectory() as temp:
            d = pathlib.Path(temp)
            subprocess.run(['openssl','req','-x509','-newkey','rsa:2048','-nodes','-subj','/CN=localhost',
                '-addext','subjectAltName=DNS:localhost','-days','1','-keyout',str(d/'private'),'-out',str(d/'chain')],
                check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
            result = subprocess.run([sys.executable,'-I','-B',str(ROOT/'server.py'),'issue','--tokens',str(d/'tokens')],
                check=True,capture_output=True)
            token=result.stdout.strip()
            self.assertEqual(hashlib.sha256(token).hexdigest(),(d/'tokens').read_text().strip())
            with socket.socket() as s:
                s.bind(('127.0.0.1',0))
                port=s.getsockname()[1]
            cmd[0]=sys.executable
            cmd[3]=str(ROOT/'server.py')
            cmd=[a.replace('%d/',str(d)+'/') for a in cmd]
            cmd[cmd.index('--listen')+1]='127.0.0.1'
            cmd[cmd.index('--port')+1]=str(port)
            self.assertTrue(ipaddress.ip_address(cmd[cmd.index('--listen')+1]).is_loopback)
            with subprocess.Popen(cmd,stdout=subprocess.PIPE,stderr=subprocess.PIPE) as worker:
                try:
                    self.assertIn(b'ready',worker.stdout.readline())
                    ctx=ssl.create_default_context(cafile=str(d/'chain'))
                    with socket.create_connection(('127.0.0.1',port),timeout=4) as conn:
                        with ctx.wrap_socket(conn,server_hostname='localhost') as client:
                            client.sendall(b'POST /v1/check HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer '+token+b'\r\nContent-Length: 0\r\n\r\n')
                            self.assertIn(b'204 No Content',client.recv(4096))
                finally:
                    worker.terminate()
                    worker.wait(timeout=4)


if __name__=='__main__':
    unittest.main(verbosity=2)
