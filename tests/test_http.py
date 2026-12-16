"""Run with python3 -m unittest discover -s tests. Isolated, loopback only."""
from http.cookiejar import CookieJar
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.request import build_opener, ProxyHandler, HTTPCookieProcessor, Request
from urllib.error import HTTPError, URLError
import json, secrets, socket, sqlite3, subprocess, sys, time, unittest

ROOT = Path(__file__).resolve().parents[1]
PASSWORD = "Local-test-123!"


class Client:
    def __init__(self, origin):
        self.origin = origin
        self.jar = CookieJar()
        self.http = build_opener(ProxyHandler({}), HTTPCookieProcessor(self.jar))

    def call(self, path, body=None, expect=200, headers=None):
        req = Request(self.origin+'/api/'+path,
                      None if body is None else json.dumps(body).encode(),
                      {'Content-Type': 'application/json', 'Origin': self.origin, **(headers or {})})
        try:
            response = self.http.open(req, timeout=6)
        except HTTPError as err:
            response = err
        with response:
            data = json.load(response)
            if response.status != expect or (expect != 200 and not data.get('error')):
                raise AssertionError((path, response.status, data))
            return data


class Chat(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.cli = [sys.executable, str(ROOT/'server.py'), '--db', str(Path(tmp.name)/'test.sqlite')]
        with socket.socket() as s:
            s.bind(('127.0.0.1', 0))
            self.port = s.getsockname()[1]
        self.url = f'http://127.0.0.1:{self.port}'
        self.start()

    def start(self):
        self.proc = subprocess.Popen(self.cli + ['serve','--port',str(self.port)], cwd=ROOT)
        self.addCleanup(self.stop)
        for _ in range(80):
            if self.proc.poll() is not None:
                self.fail('server exited')
            try:
                Client(self.url).call('me')
                return
            except URLError:
                time.sleep(.05)
        self.fail('startup timeout')

    def stop(self):
        if self.proc.poll() is None:
            self.proc.terminate()
            self.proc.wait(timeout=5)

    def invite(self):
        return subprocess.check_output(self.cli+['invite'], cwd=ROOT, text=True).strip()

    def test_wizard_files(self):
        client = Client(self.url)
        for name in ('', 'app.js', 'style.css', 'icon.svg', 'manifest.webmanifest'):
            with client.http.open(self.url+'/'+name, timeout=4) as response:
                self.assertEqual(response.status, 200)
                self.assertTrue(response.read())

    def test_public_name_and_install_identity(self):
        client = Client(self.url)
        with client.http.open(self.url+'/', timeout=4) as response:
            page = response.read()
            self.assertIn(b'<title>Chat</title>',page)
            self.assertIn(b'name="apple-mobile-web-app-title" content="Chat"',page)
            self.assertIn(b'id="soundPackOpen"',page)
            self.assertIn(b'id="soundFiles" type="file"',page)
            self.assertNotIn(b'name="soundFiles"',page)
        with client.http.open(self.url+'/manifest.webmanifest', timeout=4) as response:
            manifest = json.load(response)
        self.assertEqual((manifest['name'],manifest['short_name']),('Chat','Chat'))
        self.assertEqual((manifest['id'],manifest['start_url'],manifest['scope']),('/','/','/'))

    def test_internal_presence_only_aggregate_and_key(self):
        client = Client(self.url)
        endpoint = 'internal/presence'
        key = secrets.token_hex(32)
        headers = {'X-Qexus-Presence-Key': key}
        client.call(endpoint, expect=404, headers=headers)
        self.stop()
        db = Path(self.cli[-1])
        db.with_name('presence.key').write_text(key)
        self.start()
        client.call(endpoint, expect=404)
        client.call(endpoint, expect=404, headers={'X-Qexus-Push-Key': key})
        client.call(endpoint, expect=404, headers={'X-Qexus-Presence-Key': secrets.token_hex(32)})
        self.assertEqual(client.call(endpoint, headers=headers), {'online': 0})

        now = int(time.time())
        with sqlite3.connect(db) as conn:
            conn.executemany('INSERT INTO users(uin,nick,salt,digest,seen) VALUES(?,?,?,?,?)',
                             [(10001, 'Private nickname A', b'', b'', now),
                              (10002, 'Private nickname B', b'', b'', now-60),
                              (10003, 'Private nickname C', b'', b'', now)])
        self.assertEqual(client.call(endpoint, headers=headers), {'online': 2})

    def test_admin_overview_and_aggregate_visits(self):
        guest, admin, member = (Client(self.url) for _ in range(3))
        guest.call('admin/overview', expect=401)
        guest.call('visit', {})
        guest.call('visit', {})
        uin = admin.call('register',dict(nick='Админ',invite=self.invite(),password=PASSWORD))['user']['uin']
        member.call('register',dict(nick='Участник',invite=self.invite(),password=PASSWORD))
        admin.call('admin/overview', expect=403)
        Path(self.cli[-1]).with_name('admin-uin').write_text(str(uin))
        self.stop()
        self.start()
        self.assertTrue(admin.call('me')['admin'])
        self.assertFalse(member.call('me')['admin'])
        member.call('admin/overview', expect=403)
        result = admin.call('admin/overview')
        self.assertEqual(result['accounts'], {'registered':2,'online':2})
        self.assertEqual(result['visits'], {'today':2,'week':2,'total':2})
        self.assertEqual(set(result['users'][0]), {'uin','nick','status'})
        member.call('logout', {})
        online = admin.call('admin/overview?online=1')
        self.assertEqual([x['uin'] for x in online['users']], [uin])
        admin.call('logout', {})
        admin.call('admin/overview', expect=401)

    def test_expired_invite(self):
        code = self.invite()
        db = sqlite3.connect(self.cli[-1])
        try:
            with db:
                db.execute('UPDATE invites SET expires=0')
        finally:
            db.close()
        visitor = Client(self.url)
        visitor.call('register', dict(nick='Оля', invite=code, password=PASSWORD), 400)
        self.assertIsNone(visitor.call('me')['user'])

    def test_chat(self):
        a,b,c,guest = (Client(self.url) for _ in range(4))
        self.assertIsNone(guest.call('me')['user'])
        def register(client, nick, token):
            user = client.call('register',dict(nick=nick,invite=token,password=PASSWORD))['user']
            self.assertEqual(client.call('me')['user']['uin'],user['uin'])
            self.assertEqual(user['nick'],nick)
            self.assertTrue(any(ck.has_nonstandard_attr('HttpOnly') for ck in client.jar))
            return user['uin']
        x = register(a,'Лана',self.invite())
        invite = a.call('invites',{})['invite']
        y = register(b,'Кекс',invite)
        self.assertNotEqual(x,y)
        guest.call('register',dict(nick='Guest',invite=invite,password=PASSWORD),400)
        z = register(c,'Саша',self.invite())
        def contacts(client):
            return client.call('contacts')['contacts']
        self.assertEqual([u['uin'] for u in contacts(a)],[y])
        self.assertEqual([u['uin'] for u in contacts(b)],[x])
        self.assertFalse(contacts(c))
        a.call('status',dict(status='away'))
        self.assertEqual(contacts(b)[0]['status'],'away')
        a.call('status',dict(status='online'))
        self.assertEqual(contacts(b)[0]['status'],'online')
        def history(client,target,after=0,expect=200):
            return client.call(f'messages?uin={target}&after={after}',expect=expect).get('messages',[])
        first = a.call('messages',dict(uin=y,text='Привіт! 🌼'))['message']
        self.assertEqual(contacts(b)[0]['unread'],1)
        self.assertEqual(history(b,x),[first])
        self.assertEqual(contacts(b)[0]['unread'],0)
        second = b.call('messages',dict(uin=x,text='Привет!'))['message']
        self.assertEqual(history(a,y,first['id']),[second])
        self.assertEqual(history(a,y),[first,second])
        self.assertFalse(history(guest,y,expect=401))
        self.assertFalse(history(c,y,expect=403))
        self.assertTrue(c.call('contacts',dict(uin=x))['pending'])
        self.assertFalse(history(c,x,expect=403))
        self.assertFalse(history(a,z,expect=403))
        self.assertEqual(a.call('contacts')['requests'],[{'uin':z,'nick':'Саша'}])
        self.assertFalse(b.call('contacts')['requests'])
        b.call('contacts/respond',dict(uin=z,accept=True),404)
        self.assertTrue(a.call('contacts/respond',dict(uin=z,accept=True))['connected'])
        self.assertFalse(history(c,x))
        self.assertEqual(a.call('contacts')['requests'],[])
        a.call('logout',{})
        self.assertIsNone(a.call('me')['user'])
        self.assertFalse(history(a,y,expect=401))
        b.call('messages',dict(uin=x,text='До встречи'))
        self.stop()
        self.start()
        a.call('login',dict(uin=x,password=PASSWORD))
        self.assertEqual([m['text'] for m in history(a,y)],['Привіт! 🌼','Привет!','До встречи'])
        self.assertEqual({u['uin'] for u in contacts(a)},{y,z})


if __name__ == '__main__':
    unittest.main()
