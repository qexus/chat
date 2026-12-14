import base64,http.client,ipaddress,json,os,re,socket,ssl,time
from pathlib import Path
from urllib.parse import urlsplit
import http_ece,jwt
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.serialization import Encoding,PublicFormat,load_pem_private_key

SOCK='/run/qexus-messenger-relay/origin.sock'
CONTEXT=ssl.create_default_context()
BODY=b'{"type":"message"}'
def urlbytes(x): return base64.urlsafe_b64decode(x+'='*((-len(x))%4))
def b64(x): return base64.urlsafe_b64encode(x).decode().rstrip('=')
def allowed(host): return host in {'fcm.googleapis.com','updates.push.services.mozilla.com','push.services.mozilla.com','web.push.apple.com'} or bool(re.fullmatch(r'[a-z0-9-]+[.]push[.]apple[.]com',host or ''))

class Unix(http.client.HTTPConnection):
    def connect(self):
        self.sock=socket.socket(socket.AF_UNIX)
        self.sock.settimeout(4)
        self.sock.connect(SOCK)

class PublicHTTPS(http.client.HTTPSConnection):
    def connect(self):
        # Resolve once; only dial validated public addresses. SNI and certificate stay bound to provider.
        entries=socket.getaddrinfo(self.host,443,type=socket.SOCK_STREAM)
        for fam,kind,proto,_,addr in entries[:8]:
            ip=ipaddress.ip_address(addr[0])
            if not ip.is_global or ip.is_multicast or ip.is_loopback or ip.is_reserved or getattr(ip,'ipv4_mapped',None): continue
            s=socket.socket(fam,kind,proto);s.settimeout(self.timeout)
            try:
                s.connect(addr)
                self.sock=CONTEXT.wrap_socket(s,server_hostname=self.host)
                return
            except OSError:
                s.close()
        raise OSError('Provider network unavailable')

def relay(key, path, body):
    c=Unix('chat.qexus.org',timeout=4)
    try:
        c.request('POST','/api/internal/push/'+path,json.dumps(body).encode(),
                  {'Host':'chat.qexus.org','Content-Type':'application/json','X-Qexus-Push-Key':key})
        r=c.getresponse()
        if r.status!=200: raise OSError('Queue unavailable')
        return json.loads(r.read(100000))
    finally: c.close()

def envelope(private,job):
    peer=urlbytes(job['client_key'])
    ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(),peer)
    ciphertext=http_ece.encrypt(BODY,private_key=ec.generate_private_key(ec.SECP256R1()),dh=peer,
                                auth_secret=urlbytes(job['auth']),version='aes128gcm')
    u=urlsplit(job['endpoint'])
    proof=jwt.encode({'aud':'https://'+u.hostname,'exp':int(time.time())+3600,
                      'sub':'https://chat.qexus.org/'},private,algorithm='ES256')
    pub=b64(private.public_key().public_bytes(Encoding.X962,PublicFormat.UncompressedPoint))
    return ciphertext,{'Authorization':f'vapid t={proof}, k={pub}','Content-Encoding':'aes128gcm',
                       'Content-Type':'application/octet-stream','TTL':'120','Urgency':'normal','Topic':'qexus-inbox'}

def deliver(private,job):
    raw=job['endpoint']
    u=urlsplit(raw)
    if (not re.fullmatch(r'https://[a-z0-9.-]+/[A-Za-z0-9/._~:=%+!-]+',raw)
        or u.scheme!='https' or not allowed(u.hostname) or u.netloc!=u.hostname
        or any(part in ('.','..') for part in u.path.split('/'))):
        return 'gone'
    try:
        data,headers=envelope(private,job)
    except (ValueError, TypeError, KeyError):
        return 'gone'
    conn=PublicHTTPS(u.hostname,443,timeout=4)
    try:
        conn.request('POST',u.path,data,headers)
        r=conn.getresponse()
        # http.client never follows redirects.
        if 200<=r.status<300: return 'sent'
        if r.status in (404,410) or 300<=r.status<400: return 'gone'
        return 'retry'
    except OSError:
        return 'retry'
    finally:
        conn.close()

def main():
    credentials=Path(os.environ['CREDENTIALS_DIRECTORY'])
    private=load_pem_private_key((credentials/'key').read_bytes(),password=None)
    key=(credentials/'relay').read_text().strip()
    while True:
        try:
            for job in relay(key,'fetch',{})['jobs']:
                result=deliver(private,job)
                relay(key,'result',{'id':job['id'],'message':job['message'],'result':result})
        except (OSError, http.client.HTTPException, ValueError, KeyError):
            # Do not log push endpoints, bearer keys, account identifiers or ciphertext.
            time.sleep(3)
        time.sleep(3)
if __name__=='__main__': main()

