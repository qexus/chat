from pathlib import Path
import math,struct,sys,zlib
p=Path(sys.argv[1])
petals=[]
colors=[(160,255,163),(111,237,177),(248,175,81),(98,237,170),(100,226,166),(108,232,186),(165,248,172),(188,255,169)]
for i,(r,g,b) in enumerate(colors):
 a=(i*45-90)*math.pi/180
 ux,uy=math.cos(a),math.sin(a)
 petals.append((ux,uy,.5+.199*ux,.48+.199*uy,(r,g,b)))
def shot(x,y):
 dx=x-.42;dy=y-.36
 light=max(0,1-1.55*math.hypot(dx,dy))
 r,g,b=12+16*light,25+30*light,49+41*light
 # Soft edge below the flower.
 if math.hypot(x-.507,y-.504)<.337:
  v=(1-math.hypot(x-.507,y-.504)/.338)*.45
  r,g,b=r*(1-v),g*(1-v),b*(1-v)
 for ux,uy,cx,cy,col in petals:
  qx,qy=x-cx,y-cy
  long=qx*ux+qy*uy
  short=-qx*uy+qy*ux
  v=(long/.116)**2+(short/.074)**2
  if v<1:
   brightness=.86+.14*max(0,min(1,(long+.116)/.232))
   r,g,b=[c*brightness for c in col]
   if v>.9:r,g,b=r*.94,g*.94,b*.94
 rad=math.hypot(x-.5,y-.48)
 if rad<.128:r,g,b=9,24,44
 if .065<rad<.101:r,g,b=238,255,241
 # Bold Q tail; secondary to the petals.
 z=max(0,min(1,((x-.54)*.065+(y-.52)*.067)/(.065**2+.067**2)))
 if math.hypot(x-(.54+.065*z),y-(.52+.067*z))<.017:r,g,b=238,255,241
 return int(r),int(g),int(b)
def chunk(name,value):
 return struct.pack('>I',len(value))+name+value+struct.pack('>I',zlib.crc32(name+value))
def render(n,name):
 data=bytearray()
 for i in range(n):
  data.append(1)
  prev=[0]*3
  for j in range(n):
   samples=[shot((j+x)/n,(i+y)/n) for x,y in ((.25,.25),(.75,.25),(.25,.75),(.75,.75))]
   for k in range(3):
    c=sum(v[k] for v in samples)//4
    data.append((c-prev[k])%256)
    prev[k]=c
 png=b'\x89PNG\r\n\x1a\n'+chunk(b'IHDR',struct.pack('>IIBBBBB',n,n,8,2,0,0,0))+chunk(b'IDAT',zlib.compress(data,9))+chunk(b'IEND',b'')
 (p/name).write_bytes(png)
for n,name in ((180,'apple-touch-icon-v2.png'),(192,'qexus-flower-192.png'),(512,'qexus-flower-512.png')): render(n,name)

