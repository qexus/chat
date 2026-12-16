"""QEXUS: isolated, loopback-only text messenger for small trusted groups."""
import argparse
import base64
import ipaddress
from collections import defaultdict, deque
from contextlib import closing
from datetime import datetime, timedelta
import hashlib
import hmac
from http.cookies import SimpleCookie, CookieError
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import secrets
import sqlite3
import threading
import time
import unicodedata
from urllib.parse import parse_qs, urlsplit
from zoneinfo import ZoneInfo

STATS_TZ = ZoneInfo('America/Toronto')

STATIC = Path(__file__).resolve().parent / 'static'
TYPES = {'index.html':'text/html', 'style.css':'text/css', 'app.js':'text/javascript',
         'sw.js':'text/javascript', 'push.js':'text/javascript', 'apple-touch-icon-v2.png':'image/png','qexus-flower-192.png':'image/png','qexus-flower-512.png':'image/png','icon.svg':'image/svg+xml', 'manifest.webmanifest':'application/manifest+json'}
SESSION_SECS = 7 * 86400
PRESENCE_SECS = 60
SCHEMA = """
PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS users(
    uin INTEGER PRIMARY KEY, nick TEXT NOT NULL, salt BLOB NOT NULL, digest BLOB NOT NULL,
    status TEXT DEFAULT 'online', seen INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS sessions(
    token BLOB PRIMARY KEY, owner INTEGER REFERENCES users, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS invites(
    token BLOB PRIMARY KEY, owner INTEGER REFERENCES users, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS contacts(
    owner INTEGER REFERENCES users, peer INTEGER REFERENCES users, read_id INTEGER DEFAULT 0,
    PRIMARY KEY(owner,peer), CHECK(owner<>peer));
CREATE TABLE IF NOT EXISTS messages(
    id INTEGER PRIMARY KEY, sender INTEGER REFERENCES users, recipient INTEGER REFERENCES users,
    text TEXT NOT NULL, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS dialog ON messages(sender,recipient,id);
CREATE TABLE IF NOT EXISTS visit_days(
    day TEXT PRIMARY KEY, visits INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS signup_guard(
    challenge TEXT PRIMARY KEY, scope TEXT NOT NULL, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS signup_guard_scope ON signup_guard(scope,at);
CREATE INDEX IF NOT EXISTS signup_guard_at ON signup_guard(at);
CREATE TABLE IF NOT EXISTS push_devices(
    id TEXT PRIMARY KEY, owner INTEGER NOT NULL REFERENCES users,
    session BLOB NOT NULL REFERENCES sessions ON DELETE CASCADE,
    endpoint TEXT NOT NULL, client_key TEXT NOT NULL, auth TEXT NOT NULL,
    last_queued INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS push_owner ON push_devices(owner);
CREATE INDEX IF NOT EXISTS push_session ON push_devices(session);
CREATE TABLE IF NOT EXISTS push_queue(
    device TEXT PRIMARY KEY REFERENCES push_devices ON DELETE CASCADE,
    message INTEGER NOT NULL, due INTEGER NOT NULL, expires INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS push_due ON push_queue(due);
CREATE TABLE IF NOT EXISTS contact_requests(
    sender INTEGER NOT NULL REFERENCES users, recipient INTEGER NOT NULL REFERENCES users,
    made INTEGER NOT NULL, declined INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(sender,recipient), CHECK(sender<>recipient));
CREATE INDEX IF NOT EXISTS incoming_contact_requests ON contact_requests(recipient,declined,made);
"""

def connect(path):
    db = sqlite3.connect(path, timeout=8)
    db.row_factory = sqlite3.Row
    db.execute('PRAGMA foreign_keys=ON')
    return db

def digest(value):
    return hashlib.sha256(value.encode()).digest()

hash_slots = threading.BoundedSemaphore(2)

def password_hash(password, salt):
    with hash_slots:
        return hashlib.scrypt(password.encode(), salt=salt, n=32768, r=8, p=1, maxmem=67108864)

def make_invite(db, owner=None, hours=24):
    token = secrets.token_urlsafe(24)
    now = int(time.time())
    db.execute('DELETE FROM invites WHERE expires<=?', (now,))
    db.execute('INSERT INTO invites VALUES(?,?,?)', (digest(token), owner, now+3600*hours))
    return token

def link(db, a, b):
    db.executemany('INSERT OR IGNORE INTO contacts(owner,peer) VALUES(?,?)', [(a,b),(b,a)])

class Error(Exception):
    def __init__(self, code=400, message='Проверьте введённые данные.'):
        self.code, self.message = code, message

def number(value, allow_zero=False):
    if not re.fullmatch(r'[0-9]{1,18}', str(value)) or (not allow_zero and not int(value)):
        raise Error()
    return int(value)

def field(data, key, limit, minimum=1):
    value = data.get(key)
    if not isinstance(value, str):
        raise Error()
    if key != 'password':
        value = value.strip()
    if not minimum <= len(value) <= limit:
        raise Error()
    value.encode('utf8')  # reject unpaired surrogates before database access
    return value

# Single loopback service: cap expensive operations globally, independently per route.
windows = defaultdict(deque)
limit_lock = threading.Lock()
last_sweep = 0
window_expirations = {}
def throttle(route, maximum, seconds=60):
    global last_sweep
    with limit_lock:
        now = time.monotonic()
        if now-last_sweep >= 60:
            for old in [key for key, expiry in window_expirations.items() if expiry <= now]:
                window_expirations.pop(old,None)
                windows.pop(old,None)
            last_sweep = now
        if route not in windows and len(windows)>=12000:
            raise Error(429,'Слишком много попыток. Подождите немного.')
        q = windows[route]
        while q and q[0] <= now - seconds:
            q.popleft()
        if len(q) >= maximum:
            raise Error(429, 'Слишком много попыток. Подождите немного.')
        q.append(now)
        window_expirations[route] = now+seconds

def push_host(host):
    return host in {'fcm.googleapis.com','updates.push.services.mozilla.com','push.services.mozilla.com',
                    'web.push.apple.com'} or bool(re.fullmatch(r'[a-z0-9-]+[.]push[.]apple[.]com',host or ''))

def subscription(data):
    endpoint = field(data,'endpoint',1200)
    url = urlsplit(endpoint)
    if (not re.fullmatch(r'https://[a-z0-9.-]+/[A-Za-z0-9/._~:=%+!-]+',endpoint)
        or url.scheme!='https' or not push_host(url.hostname) or url.netloc != url.hostname
        or any(part in ('.','..') for part in url.path.split('/'))):
        raise Error(400,'Этот сервис уведомлений не поддерживается.')
    keys = data.get('keys')
    if not isinstance(keys,dict): raise Error()
    public, auth = field(keys,'p256dh',87,87), field(keys,'auth',22,22)
    for value, size in ((public,65),(auth,16)):
        if not re.fullmatch(r'[A-Za-z0-9_-]+',value): raise Error()
        raw = base64.urlsafe_b64decode(value+'='*((-len(value))%4))
        if len(raw)!=size or (size==65 and raw[0]!=4): raise Error()
    return endpoint,public,auth

class Handler(BaseHTTPRequestHandler):
    timeout = 10

    def log_message(self, *args):
        pass  # never log invite URLs, cookies or message contents

    def reply(self, obj, code=200, mime='application/json'):
        payload = obj if isinstance(obj, bytes) else json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header('Content-Type', mime if mime.startswith('image/') else mime + '; charset=utf-8')
        self.send_header('Content-Length', str(len(payload)))
        self.send_header('Cache-Control','no-store')
        self.send_header('X-Content-Type-Options','nosniff')
        self.send_header('Referrer-Policy','no-referrer')
        self.send_header('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'")
        if code == 200 and self.cookie is not None:
            age = SESSION_SECS if self.cookie else 0
            secure = '; Secure' if self.server.origin else ''
            self.send_header('Set-Cookie', f'qsession={self.cookie}; Path=/; HttpOnly; SameSite=Strict; Max-Age={age}{secure}')
        self.end_headers()
        self.wfile.write(payload)

    def do_GET(self):
        self.cookie = None
        try:
            host = self.headers.get('Host','')
            origins = {self.server.origin} if self.server.origin else {
                f'http://{name}:{self.server.server_port}' for name in ('localhost','127.0.0.1')}
            scheme = 'https' if self.server.origin else 'http'
            origin = f'{scheme}://{host}'
            if origin not in origins or self.headers.get('Origin', origin) != origin:
                raise Error(403, 'Недопустимый адрес запроса.')
            parts = urlsplit(self.path)
            path = parts.path
            data = {k:v[0] for k,v in parse_qs(parts.query, max_num_fields=10).items()}
            if self.command == 'POST':
                if self.headers.get('Sec-Fetch-Site','same-origin') not in ('same-origin','none'):
                    raise Error(403, 'Запрос с другого сайта запрещён.')
                if self.headers.get_content_type() != 'application/json':
                    raise Error(415, 'Нужен формат JSON.')
                size = int(self.headers.get('Content-Length','0'))
                if not 0 < size <= 32768:
                    raise Error(413, 'Проверьте размер запроса.')
                data = json.loads(self.rfile.read(size).decode())
                if not isinstance(data,dict):
                    raise Error()
            elif not path.startswith('/api/'):
                file = 'index.html' if path=='/' else path[1:]
                if file not in TYPES or not (STATIC/file).is_file():
                    raise Error(404,'Файл не найден.')
                return self.reply((STATIC/file).read_bytes(), mime=TYPES[file])

            with closing(connect(self.server.db)) as db, db:
                result = self.api(db, self.command+' '+path, data)
            self.reply(result)
        except Error as e:
            self.reply({'error':e.message},e.code)
        except (ValueError, UnicodeError, RecursionError, CookieError):
            self.reply({'error':'Некорректный запрос.'},400)
        except sqlite3.Error:
            self.reply({'error':'Хранилище временно недоступно.'},503)

    do_POST = do_GET

    def signup_scope(self):
        if not self.server.origin:
            return self.client_address[0]
        # The private nginx origin overwrites this header with the Cloudflare address.
        try:
            ip = ipaddress.ip_address(self.headers.get('X-Qexus-Client-IP', ''))
        except ValueError:
            raise Error(403, 'Не удалось проверить подключение.')
        if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped:
            ip = ip.ipv4_mapped
        return str(ipaddress.ip_network(f'{ip}/64', strict=False)) if ip.version == 6 else str(ip)

    def proof(self, scope, data, now):
        value = field(data,'proof',120)
        work = field(data,'work',12)
        if not re.fullmatch(r'\d{10}\.[0-9a-f]{24}\.[0-9a-f]{32}',value) or not re.fullmatch(r'[0-9]{1,9}',work):
            raise Error(400,'Обнови проверку регистрации и попробуй ещё раз.')
        seed, tag = value.rsplit('.',1)
        target = hmac.new(self.server.challenge_key, (scope+'|'+seed).encode(), hashlib.sha256).hexdigest()[:32]
        if not hmac.compare_digest(tag,target) or not 2 <= now-int(seed.split('.')[0]) <= 600:
            raise Error(400,'Проверка регистрации устарела. Нажми «Получить номер» ещё раз.')
        if not hashlib.sha256((value+':'+work).encode()).hexdigest().startswith('000'):
            raise Error(400,'Проверка регистрации не пройдена.')
        return value

    def api(self, db, route, data):
        cookies = SimpleCookie(self.headers.get('Cookie',''))
        token = digest(cookies['qsession'].value if 'qsession' in cookies else '')
        now = int(time.time())
        if route == 'GET /api/internal/presence':
            if not self.server.presence_secret or not hmac.compare_digest(self.headers.get('X-Qexus-Presence-Key','').encode(), self.server.presence_secret):
                raise Error(404,'Нет такой команды.')
            tally = db.execute('SELECT COUNT(*) FROM users WHERE seen>?',(now-PRESENCE_SECS,)).fetchone()[0]
            return {'online': tally}
        if route in ('POST /api/internal/push/fetch','POST /api/internal/push/result'):
            if not self.server.push_secret or not hmac.compare_digest(
                  self.headers.get('X-Qexus-Push-Key','').encode(), self.server.push_secret):
                raise Error(404,'Нет такой команды.')
            if route.endswith('/fetch'):
                db.execute('DELETE FROM push_queue WHERE expires<=?',(now,))
                rows = db.execute("""SELECT d.id, d.endpoint, d.client_key, d.auth, q.message
                    FROM push_queue q JOIN push_devices d ON d.id=q.device
                    JOIN sessions s ON s.token=d.session
                    WHERE due<=? AND s.expires>? ORDER BY due LIMIT 8""",(now,now))
                return {'jobs':[dict(r) for r in rows]}
            endpoint_id = field(data,'id',64,64)
            msg = number(data.get('message'))
            result = data.get('result')
            if result == 'gone':
                db.execute('DELETE FROM push_devices WHERE id=?',(endpoint_id,))
            elif result == 'retry':
                db.execute("""UPDATE push_queue SET attempts=attempts+1, due=? + 15*(1<<attempts)
                    WHERE device=? AND message=? AND attempts<4""",(now,endpoint_id,msg))
                db.execute('DELETE FROM push_queue WHERE device=? AND message=? AND attempts>=4',(endpoint_id,msg))
            elif result == 'sent':
                db.execute('DELETE FROM push_queue WHERE device=? AND message=?',(endpoint_id,msg))
            else: raise Error()
            return {}
        if route == 'POST /api/visit':
            throttle('visit:total', 240)
            throttle(('visit', self.signup_scope()), 18)
            today = datetime.fromtimestamp(now, STATS_TZ).date().isoformat()
            db.execute('INSERT INTO visit_days VALUES (?,1) ON CONFLICT(day) DO UPDATE SET visits=visits+1',
                       (today,))
            return {'counted':True}
        if route == 'GET /api/signup':
            if not self.server.public_signup:
                return {'open':False}
            scope = self.signup_scope()
            throttle('signup:challenge:total',90)
            seed = f'{now}.{secrets.token_hex(12)}'
            tag = hmac.new(self.server.challenge_key, (scope+'|'+seed).encode(), hashlib.sha256).hexdigest()[:32]
            return {'open':True, 'proof':seed+'.'+tag}

        if route in ('POST /api/register','POST /api/login'):
            throttle(route, 45 if route.endswith('/login') else 15)
            client = self.signup_scope()
            throttle((route,client),12 if route.endswith('/login') else 8)
            password = field(data,'password',128,8)
            if route.endswith('/register'):
                nick = field(data,'nick',32)
                if any(unicodedata.category(c).startswith('C') for c in nick):
                    raise Error()
                public = self.server.public_signup
                invite = digest(field(data,'invite',100)) if data.get('invite') else None
                proof = None
                if public:
                    if data.get('company','') != '':
                        raise Error(400,'Не удалось завершить регистрацию.')
                    scope = self.signup_scope()
                    proof = self.proof(scope,data,now)
                    scope_id = hmac.new(self.server.quota_key, scope.encode(), hashlib.sha256).hexdigest()
                    if db.execute('SELECT 1 FROM signup_guard WHERE challenge=?',(proof,)).fetchone():
                        raise Error(400,'Проверка уже использована. Попробуй ещё раз.')
                    if (db.execute('SELECT count(*) FROM signup_guard WHERE scope=? AND at>?',(scope_id,now-86400)).fetchone()[0]>=4
                      or db.execute('SELECT count(*) FROM signup_guard WHERE at>?',(now-86400,)).fetchone()[0]>=30):
                        raise Error(429,'Лимит новых аккаунтов исчерпан. Попробуй позже.')
                elif invite is None:
                    raise Error(400,'Нужно приглашение.')
                salt = secrets.token_bytes(16)
                hashed = password_hash(password,salt)
                db.execute('BEGIN IMMEDIATE')
                ticket = None
                if public:
                    db.execute('DELETE FROM signup_guard WHERE at<=?',(now-86400,))
                    if db.execute('SELECT 1 FROM signup_guard WHERE challenge=?',(proof,)).fetchone():
                        raise Error(400,'Проверка уже использована. Попробуй ещё раз.')
                    if (db.execute('SELECT count(*) FROM signup_guard WHERE scope=?',(scope_id,)).fetchone()[0] >= 4
                      or db.execute('SELECT count(*) FROM signup_guard').fetchone()[0] >= 30):
                        raise Error(429,'Лимит новых аккаунтов исчерпан. Попробуй позже.')
                    db.execute('INSERT INTO signup_guard VALUES (?,?,?)',(proof,scope_id,now))
                if invite is not None:
                    ticket = db.execute('DELETE FROM invites WHERE token=? AND expires>? RETURNING owner',
                                        (invite,int(time.time()))).fetchone()
                    if not ticket and not public:
                        raise Error(400,'Приглашение недействительно или уже использовано.')
                me = db.execute('SELECT COALESCE(MAX(uin),10000)+1 FROM users').fetchone()[0]
                db.execute('INSERT INTO users(uin,nick,salt,digest,seen) VALUES(?,?,?,?,?)',
                           (me,nick,salt,hashed,now))
                if ticket and ticket['owner']:
                    link(db,me,ticket['owner'])
            else:
                me = number(data.get('uin'))
                row = db.execute('SELECT * FROM users WHERE uin=?',(me,)).fetchone()
                check = password_hash(password,row['salt'] if row else bytes(16))
                if not row or not hmac.compare_digest(row['digest'],check):
                    raise Error(401,'Неверный номер или пароль.')
                db.execute("UPDATE users SET seen=?,status='online' WHERE uin=?",(now,me))
            self.cookie = secrets.token_urlsafe(32)
            db.execute('DELETE FROM sessions WHERE token=? OR expires<=?',(token,now))
            db.execute('INSERT INTO sessions VALUES(?,?,?)',(digest(self.cookie),me,now+SESSION_SECS))
            return {'user':dict(db.execute('SELECT uin,nick,status FROM users WHERE uin=?',(me,)).fetchone()),
                    'admin':me == self.server.admin_uin}

        user = db.execute('''SELECT uin,nick,status,seen FROM sessions JOIN users ON owner=uin
                             WHERE token=? AND expires>?''',(token,now)).fetchone()
        if not user:
            if route=='GET /api/me':
                return {'user':None}
            raise Error(401,'Войдите в сеть.')
        me = user['uin']
        if self.headers.get("X-Qexus-UIN",str(me)) != str(me):
            raise Error(401,"Аккаунт изменился. Обновите страницу.")
        if now-user['seen']>=10:
            db.execute('UPDATE users SET seen=? WHERE uin=?',(now,me))
        if route=='GET /api/me':
            return {'user':{k:user[k] for k in ('uin','nick','status')},
                    'admin':me == self.server.admin_uin}
        if route=='GET /api/admin/overview':
            if me != self.server.admin_uin:
                raise Error(403,'Нет доступа к админке.')
            throttle((route,me),30)
            after = number(data.get('after','0'),allow_zero=True)
            active = data.get('online') == '1'
            today = datetime.fromtimestamp(now,STATS_TZ).date()
            counts = db.execute("""SELECT COUNT(*) AS registered,
                    COUNT(CASE WHEN seen>? THEN 1 END) AS online FROM users""",
                    (now-PRESENCE_SECS,)).fetchone()
            visits = db.execute("""SELECT
                    COALESCE(SUM(CASE WHEN day=? THEN visits END),0) AS today,
                    COALESCE(SUM(CASE WHEN day>=? THEN visits END),0) AS week,
                    COALESCE(SUM(visits),0) AS total FROM visit_days""",
                    (today.isoformat(),(today-timedelta(days=6)).isoformat())).fetchone()
            rows = db.execute("""SELECT uin,nick,CASE WHEN seen>? THEN status ELSE 'offline' END AS status
                    FROM users WHERE uin>? AND (?=0 OR seen>?) ORDER BY uin LIMIT 51""",
                    (now-PRESENCE_SECS,after,int(active),now-PRESENCE_SECS)).fetchall()
            return {'accounts':dict(counts),'visits':dict(visits),
                    'users':[dict(r) for r in rows[:50]],
                    'next':rows[49]['uin'] if len(rows)==51 else None}
        if route=='GET /api/push/status':
            return {'publicKey':self.server.push_public,'available':bool(self.server.push_public),
                    'hasSubscription':bool(db.execute('SELECT 1 FROM push_devices WHERE session=?',(token,)).fetchone())}
        if route=='POST /api/push/subscribe':
            if not self.server.push_secret: raise Error(503,'Уведомления ещё недоступны.')
            throttle((route,me),8,3600)
            endpoint,client_key,auth = subscription(data)
            item = hashlib.sha256(endpoint.encode()).hexdigest()
            if not db.in_transaction:
                db.execute('BEGIN IMMEDIATE')
            db.execute('DELETE FROM sessions WHERE expires<=?',(now,))
            current = db.execute('SELECT owner,session FROM push_devices WHERE id=?',(item,)).fetchone()
            if current and current['owner']!=me:
                raise Error(409,'Сначала отключи уведомления в другом аккаунте на этом устройстве.')
            if not current and db.execute('SELECT count(*) FROM push_devices WHERE owner=?',(me,)).fetchone()[0]>=5:
                raise Error(429,'Лимит устройств для уведомлений исчерпан.')
            db.execute('DELETE FROM push_devices WHERE session=? AND id!=?',(token,item))
            db.execute("""INSERT INTO push_devices(id,owner,session,endpoint,client_key,auth) VALUES(?,?,?,?,?,?)
                ON CONFLICT(id) DO UPDATE SET session=excluded.session, client_key=excluded.client_key, auth=excluded.auth""",
                (item,me,token,endpoint,client_key,auth))
            return {'enabled':True}
        if route=='POST /api/push/unsubscribe':
            db.execute('DELETE FROM push_devices WHERE session=?',(token,))
            return {'enabled':False}
        if route=='POST /api/logout':
            db.execute('DELETE FROM sessions WHERE token=?',(token,))
            db.execute('UPDATE users SET seen=0 WHERE uin=? AND NOT EXISTS(SELECT 1 FROM sessions WHERE owner=? AND expires>?)',(me,me,now))
            self.cookie = ''
            return {}
        if route=='POST /api/status':
            status = data.get('status')
            if status not in ('online','away'):
                raise Error()
            db.execute('UPDATE users SET status=?,seen=? WHERE uin=?',(status,now,me))
            return {'status':status}
        if route=='POST /api/invites':
            throttle((route,me),10,3600)
            return {'invite':make_invite(db,me)}
        if route=='GET /api/contacts':
            rows = db.execute("""SELECT uin,nick,CASE WHEN seen>? THEN status ELSE 'offline' END AS status,
                    (SELECT COUNT(*) FROM messages WHERE recipient=owner AND sender=peer AND id>read_id) AS unread
                    FROM contacts JOIN users ON uin=peer WHERE owner=? ORDER BY nick,uin""",(now-PRESENCE_SECS,me))
            reqs = db.execute('''SELECT uin,nick FROM contact_requests JOIN users ON uin=sender
                WHERE recipient=? AND declined=0 AND made>? ORDER BY made DESC LIMIT 20''',(me,now-1209600))
            return {'contacts':[dict(r) for r in rows], 'requests':[dict(r) for r in reqs]}
        if route in ('POST /api/contacts','POST /api/contacts/respond'):
            peer = number(data.get('uin'))
            if peer==me: raise Error(400,'Это твой собственный номер.')
            if not db.in_transaction: db.execute('BEGIN IMMEDIATE')
            db.execute('DELETE FROM contact_requests WHERE made<=?',(now-1209600,))
            if route.endswith('/respond'):
                throttle((route,me),30)
                incoming = db.execute('SELECT 1 FROM contact_requests WHERE sender=? AND recipient=? AND declined=0',(peer,me)).fetchone()
                if not incoming: raise Error(404,'Этот запрос больше недоступен.')
                if data.get('accept') is True:
                    link(db,me,peer)
                    db.execute('DELETE FROM contact_requests WHERE (sender=? AND recipient=?) OR (sender=? AND recipient=?)',(me,peer,peer,me))
                    return {'connected':True}
                if data.get('accept') is False:
                    db.execute('UPDATE contact_requests SET declined=1,made=? WHERE sender=? AND recipient=?',(now,peer,me))
                    return {'connected':False}
                raise Error()
            throttle((route,me),6,3600)
            if db.execute('SELECT 1 FROM contacts WHERE owner=? AND peer=?',(me,peer)).fetchone():
                return {'connected':True}
            if db.execute('SELECT 1 FROM contact_requests WHERE sender=? AND recipient=?',(peer,me)).fetchone():
                link(db,me,peer)
                db.execute('DELETE FROM contact_requests WHERE (sender=? AND recipient=?) OR (sender=? AND recipient=?)',(me,peer,peer,me))
                return {'connected':True}
            db.execute('''INSERT OR IGNORE INTO contact_requests(sender,recipient,made)
                SELECT ?,?,? WHERE EXISTS(SELECT 1 FROM users WHERE uin=?)
                AND (SELECT count(*) FROM contact_requests WHERE sender=? AND declined=0)<12
                AND (SELECT count(*) FROM contact_requests WHERE recipient=? AND declined=0)<20''',
                (me,peer,now,peer,me,peer))
            return {'pending':True}
        if route not in ('GET /api/messages','POST /api/messages'):
            raise Error(404,'Нет такой команды.')
        peer = number(data.get('uin'))
        if not db.execute('SELECT 1 FROM contacts WHERE owner=? AND peer=?',(me,peer)).fetchone():
            raise Error(403,'Добавьте собеседника в контакты.')
        if route=='POST /api/messages':
            throttle((route,me),60)
            text = field(data,'text',2000)
            at = time.time_ns()//1000000
            mid = db.execute('INSERT INTO messages(sender,recipient,text,at) VALUES(?,?,?,?)',
                             (me,peer,text,at)).lastrowid
            if self.server.push_secret:
                # Group messages per device. Jobs contain no message text or sender.
                db.execute("""INSERT INTO push_queue(device,message,due,expires)
                    SELECT d.id,?,MAX(?+2,d.last_queued+20),?+300 FROM push_devices d
                    JOIN sessions s ON s.token=d.session WHERE d.owner=? AND s.expires>?
                    ON CONFLICT(device) DO UPDATE SET message=excluded.message,expires=excluded.expires""",
                    (mid,now,now,peer,now))
                db.execute("UPDATE push_devices SET last_queued=? WHERE owner=? AND last_queued<=?",(now,peer,now-20))
            return {'message':{'id':mid,'from':me,'to':peer,'text':text,'at':at}}
        after = number(data.get('after',0),True)
        rows = db.execute('''SELECT id,sender AS "from",recipient AS "to",text,at FROM messages
                             WHERE id>? AND ((sender=? AND recipient=?) OR (sender=? AND recipient=?))
                             ORDER BY id LIMIT 100''',(after,me,peer,peer,me))
        messages = [dict(r) for r in rows]
        if messages:
            db.execute('UPDATE contacts SET read_id=MAX(read_id,?) WHERE owner=? AND peer=?',
                       (messages[-1]['id'],me,peer))
        return {'messages':messages}

if __name__ == '__main__':
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    parser.add_argument('--db',default='qexus.sqlite3')
    subs = parser.add_subparsers(dest='action',required=True)
    invite = subs.add_parser('invite')
    invite.add_argument('--hours',type=int,default=24)
    serve = subs.add_parser('serve')
    serve.add_argument('--port',type=int,default=8765)
    serve.add_argument('--origin',help='Optional exact public HTTPS origin behind trusted loopback proxy preserving Host')
    serve.add_argument('--public-signup',action='store_true')
    args = parser.parse_args()
    if getattr(args,'origin',None) and not re.fullmatch(r'https://[a-z0-9.-]+(:[0-9]+)?',args.origin):
        parser.error('expected https://hostname without trailing slash')
    with closing(connect(args.db)) as db, db:
        db.executescript(SCHEMA)
        if args.action=='invite':
            if not 1<=args.hours<=720:
                parser.error('hours: 1..720')
            token = make_invite(db,hours=args.hours)
    if args.action=='invite':
        print(token)
    else:
        with ThreadingHTTPServer(('127.0.0.1',args.port),Handler) as server:
            server.db, server.origin = args.db, args.origin
            server.public_signup = args.public_signup
            admin_config = Path(args.db).with_name('admin-uin')
            server.admin_uin = None
            if admin_config.is_file():
                value = admin_config.read_text().strip()
                if re.fullmatch(r'[1-9][0-9]{0,17}',value):
                    server.admin_uin = int(value)
            server.challenge_key = secrets.token_bytes(32)
            server.presence_secret = None
            presence_config = Path(args.db).with_name('presence.key')
            if presence_config.is_file():
                value = presence_config.read_text().strip()
                if not re.fullmatch(r'[0-9a-f]{64}',value):
                    raise SystemExit('Invalid presence key')
                server.presence_secret = value.encode()
            server.push_secret = None
            server.push_public = None
            config = Path(args.db).with_name('push-config.json')
            if config.is_file():
                settings = json.loads(config.read_text())
                if not re.fullmatch(r'[A-Za-z0-9_-]{87}',settings['public']): raise SystemExit('Invalid push public key')
                if not re.fullmatch(r'[0-9a-f]{64}',settings['relay']): raise SystemExit('Invalid relay key')
                server.push_secret = settings['relay'].encode()
                server.push_public = settings['public']
            if args.public_signup:
                key_file = Path(args.db).with_name('signup.key')
                try:
                    with key_file.open('xb') as f: f.write(secrets.token_bytes(32))
                except FileExistsError:
                    pass
                server.quota_key = key_file.read_bytes()
                if len(server.quota_key) != 32: raise SystemExit('Invalid signup key')
            print(f'http://127.0.0.1:{server.server_port}',flush=True)
            server.serve_forever()
