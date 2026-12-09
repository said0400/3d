#!/usr/bin/env python3
"""
fbx_to_mocap.py  -  يحوّل حركات Mixamo (FBX) إلى mocap.json لشخصيتك.

الاستعمال:
    python tools/fbx_to_mocap.py --avatar avatar.fbx --motions motions --out mocap.json
    (motions = مجلد فيه ملفات الحركات .fbx ، أو أي مجلد آخر)

كيف يعمل (إعادة توجيه Retarget):
  1) يقرأ دوران العظام من كل ملف حركة ويحسب اتجاه كل عظمة في العالم (FK).
  2) يحسب لعظام شخصيتك الدوران الذي يجعل كل عظمة تشير إلى نفس الاتجاه، مع الحفاظ على
     الالتواء (Twist) نسبةً إلى وضعية الراحة. وهذا يعالج اختلاف وضعية الراحة (A-pose / T-pose).
  3) يخزّن الدوران المحلي (Quaternion) لعظام شخصيتك بمعدل 30 إطاراً في الثانية.
لا يحتاج أي مكتبة خارجية (Python 3 فقط).
"""
import os, sys, json, argparse
import struct, zlib, math, collections
T=46186158000.0
def parse_fbx(path):
    f=open(path,'rb').read()
    ver=struct.unpack('<I',f[23:27])[0]
    def rd(pos):
        if ver>=7500:
            end,nprops,plen,nl=struct.unpack('<QQQB',f[pos:pos+25]);hdr=25
        else:
            end,nprops,plen,nl=struct.unpack('<IIIB',f[pos:pos+13]);hdr=13
        if end==0: return None,pos+hdr
        name=f[pos+hdr:pos+hdr+nl].decode('latin1')
        p=pos+hdr+nl; props=[]; pe=p+plen
        for _ in range(nprops):
            t=chr(f[p]);p+=1
            if t in 'YCFDLIB':
                fmt={'Y':'<h','C':'<?','F':'<f','D':'<d','L':'<q','I':'<i','B':'<b'}[t]
                sz=struct.calcsize(fmt);props.append(struct.unpack(fmt,f[p:p+sz])[0]);p+=sz
            elif t in 'fdlib':
                n,enc,cl=struct.unpack('<III',f[p:p+12]);p+=12
                raw=f[p:p+cl];p+=cl
                if enc==1: raw=zlib.decompress(raw)
                fmt={'f':'f','d':'d','l':'q','i':'i','b':'b'}[t]
                props.append(list(struct.unpack('<%d%s'%(n,fmt),raw)))
            elif t in 'SR':
                n=struct.unpack('<I',f[p:p+4])[0];p+=4
                d=f[p:p+n];p+=n
                props.append(d.decode('latin1') if t=='S' else d)
        p=pe; children=[]
        if p<end:
            while p<end:
                c,p=rd(p)
                if c is None: break
                children.append(c)
        return (name,props,children),end
    pos=27; nodes=[]
    while pos<len(f)-200:
        n,pos2=rd(pos)
        if n is None: break
        nodes.append(n);pos=pos2
    return nodes
def nm(s): return s.split('\x00')[0]
def model_props(node):
    d={}
    for c in node[2]:
        if c[0]=='Properties70':
            for p in c[2]:
                a=p[1]
                d[a[0]]=a[4:]
    return d
# quaternion helpers (x,y,z,w)
def qmul(a,b):
    ax,ay,az,aw=a;bx,by,bz,bw=b
    return (aw*bx+ax*bw+ay*bz-az*by, aw*by-ax*bz+ay*bw+az*bx, aw*bz+ax*by-ay*bx+az*bw, aw*bw-ax*bx-ay*by-az*bz)
def qinv(a): return (-a[0],-a[1],-a[2],a[3])
def qnorm(a):
    n=math.sqrt(sum(x*x for x in a)) or 1
    return tuple(x/n for x in a)
def euler_to_q(x,y,z,order):
    # three.js Euler.setFromEuler semantic
    c1,c2,c3=math.cos(x/2),math.cos(y/2),math.cos(z/2)
    s1,s2,s3=math.sin(x/2),math.sin(y/2),math.sin(z/2)
    if order=='XYZ': return (s1*c2*c3+c1*s2*s3, c1*s2*c3-s1*c2*s3, c1*c2*s3+s1*s2*c3, c1*c2*c3-s1*s2*s3)
    if order=='YXZ': return (s1*c2*c3+c1*s2*s3, c1*s2*c3-s1*c2*s3, c1*c2*s3-s1*s2*c3, c1*c2*c3+s1*s2*s3)
    if order=='ZXY': return (s1*c2*c3-c1*s2*s3, c1*s2*c3+s1*c2*s3, c1*c2*s3+s1*s2*c3, c1*c2*c3-s1*s2*s3)
    if order=='ZYX': return (s1*c2*c3-c1*s2*s3, c1*s2*c3+s1*c2*s3, c1*c2*s3-s1*s2*c3, c1*c2*c3+s1*s2*s3)
    if order=='YZX': return (s1*c2*c3+c1*s2*s3, c1*s2*c3+s1*c2*s3, c1*c2*s3-s1*s2*c3, c1*c2*c3-s1*s2*s3)
    if order=='XZY': return (s1*c2*c3-c1*s2*s3, c1*s2*c3-s1*c2*s3, c1*c2*s3+s1*s2*c3, c1*c2*c3+s1*s2*s3)
ENUMS=['ZYX','YZX','XZY','ZXY','YXZ','XYZ']
def d2r(v): return [math.radians(a) for a in v]
def load_anim(path):
    nodes=parse_fbx(path)
    d={n[0]:n for n in nodes}
    obj=d['Objects']
    models={};curves={};cnodes={};stacks=[]
    for c in obj[2]:
        if c[0]=='Model': models[c[1][0]]=(nm(c[1][1]),c)
        elif c[0]=='AnimationCurve':
            kt=[x for x in c[2] if x[0]=='KeyTime'][0][1][0]
            kv=[x for x in c[2] if x[0]=='KeyValueFloat'][0][1][0]
            curves[c[1][0]]=(kt,kv)
        elif c[0]=='AnimationCurveNode': cnodes[c[1][0]]=nm(c[1][1])
    conns=[c[1] for c in d['Connections'][2]]
    cn2model={};cn2curves=collections.defaultdict(list)
    for c in conns:
        if c[0]=='OP':
            src,dst,prop=c[1],c[2],c[3]
            if src in curves and dst in cnodes: cn2curves[dst].append((prop,src))
            if src in cnodes and dst in models: cn2model[src]=(dst,prop)
    anim=collections.defaultdict(dict)
    for cn,(m,prop) in cn2model.items():
        for axis,cid in cn2curves[cn]:
            anim[models[m][0]][(prop,axis)]=curves[cid]
    return models,anim
def interp(kt,kv,t):
    # kt in ticks, t in ticks
    if t<=kt[0]: return kv[0]
    if t>=kt[-1]: return kv[-1]
    lo,hi=0,len(kt)-1
    while hi-lo>1:
        mid=(lo+hi)//2
        if kt[mid]<=t: lo=mid
        else: hi=mid
    u=(t-kt[lo])/(kt[hi]-kt[lo]); return kv[lo]+(kv[hi]-kv[lo])*u
def bone_quats(models,anim,bonename,fps=30):
    # returns list of quats per frame, duration
    node=[m for m in models.values() if m[0]==bonename][0][1]
    p=model_props(node)
    order=ENUMS[int(p.get('RotationOrder',[0])[0])] if 'RotationOrder' in p else ENUMS[0]
    pre=qnorm(euler_to_q(*d2r(p['PreRotation'][:3]),order)) if 'PreRotation' in p else None
    post=qinv(qnorm(euler_to_q(*d2r(p['PostRotation'][:3]),order))) if 'PostRotation' in p else None
    lcl=p.get('Lcl Rotation',[0,0,0])[:3]
    ch=anim.get(bonename,{})
    return order,pre,post,lcl,ch


def vnorm(v):
    n=math.sqrt(sum(x*x for x in v)) or 1; return [x/n for x in v]
def qrot(q,v):
    x,y,z,w=q; vx,vy,vz=v
    # v' = q * v * q^-1
    ix=w*vx+y*vz-z*vy; iy=w*vy+z*vx-x*vz; iz=w*vz+x*vy-y*vx; iw=-x*vx-y*vy-z*vz
    return [ix*w+iw*-x+iy*-z-iz*-y, iy*w+iw*-y+iz*-x-ix*-z, iz*w+iw*-z+ix*-y-iy*-x]
def q_from_unit_vectors(a,b):
    d=sum(x*y for x,y in zip(a,b))
    if d>0.999999: return (0,0,0,1)
    if d<-0.999999:
        # 180 deg around any perpendicular axis
        ax=[1,0,0] if abs(a[0])<0.9 else [0,1,0]
        c=[a[1]*ax[2]-a[2]*ax[1],a[2]*ax[0]-a[0]*ax[2],a[0]*ax[1]-a[1]*ax[0]]
        c=vnorm(c); return (c[0],c[1],c[2],0)
    c=[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]]
    return qnorm((c[0],c[1],c[2],1+d))

CHILD={'Hips':'Spine','Spine':'Spine1','Spine1':'Spine2','Spine2':'Neck','Neck':'Head','Head':'HeadTop_End'}
for s in ('Left','Right'):
    CHILD[s+'Shoulder']=s+'Arm'; CHILD[s+'Arm']=s+'ForeArm'; CHILD[s+'ForeArm']=s+'Hand'; CHILD[s+'Hand']=s+'HandMiddle1'
    for f in ('Thumb','Index','Middle','Ring','Pinky'):
        for i in (1,2,3): CHILD[s+'Hand'+f+str(i)]=s+'Hand'+f+str(i+1)
OUT_BONES=['Hips','Spine','Spine1','Spine2','Neck','Head']
for s in ('Left','Right'):
    OUT_BONES+= [s+'Shoulder',s+'Arm',s+'ForeArm',s+'Hand']
    for f in ('Thumb','Index','Middle','Ring','Pinky'):
        OUT_BONES+=[s+'Hand'+f+str(i) for i in (1,2,3)]

class Rig:
    def __init__(self,path):
        nodes=parse_fbx(path); d={n[0]:n for n in nodes}
        self.models={}; self.byname={}
        for c in d['Objects'][2]:
            if c[0]=='Model':
                n=nm(c[1][1]).replace(':','')
                self.models[c[1][0]]=n
                self.byname[n]=(c[1][0],model_props(c))
        ids={v[0]:k for k,v in self.byname.items()}
        self.parent={}
        for c in d['Connections'][2]:
            if c[1][0]=='OO' and c[1][1] in ids and c[1][2] in ids: self.parent[ids[c[1][1]]]=ids[c[1][2]]
        self.anim=None
    def order(self,b):
        p=self.byname[b][1]; return ENUMS[int(p['RotationOrder'][0])] if 'RotationOrder' in p else ENUMS[0]
    def pre_post(self,b):
        p=self.byname[b][1]; o=self.order(b)
        pre=qnorm(euler_to_q(*d2r(p['PreRotation'][:3]),o)) if 'PreRotation' in p else (0,0,0,1)
        post=qinv(qnorm(euler_to_q(*d2r(p['PostRotation'][:3]),o))) if 'PostRotation' in p else (0,0,0,1)
        return pre,post
    def rest_local(self,b):
        p=self.byname[b][1]; pre,post=self.pre_post(b)
        l=p.get('Lcl Rotation',[0,0,0])[:3]
        return qnorm(qmul(qmul(pre,euler_to_q(*d2r(l),self.order(b))),post))
    def trans_dir(self,b):
        t=self.byname[b][1].get('Lcl Translation',[0,0,0])[:3]; return vnorm(t)
    def rest_world(self):
        W={}
        def f(b):
            if b in W: return W[b]
            q=self.rest_local(b)
            par=self.parent.get(b)
            W[b]=qnorm(qmul(f(par),q)) if par else q
            return W[b]
        for b in self.byname:
            if b.startswith('mixamorig'): f(b)
        return W

def convert_clip(av,an,animfile,fps=30):
    models,anim=load_anim(animfile)
    # time range
    tmax=0;tmin=1e30
    for b,ch in anim.items():
        for k,(kt,kv) in ch.items():
            tmin=min(tmin,kt[0]); tmax=max(tmax,kt[-1])
    dur=(tmax-tmin)/T
    n=max(1,int(round(dur*fps))+1)
    # name map: anim bone names have colon
    animname={nm_.replace(':',''):nm_ for nm_ in anim}
    avW=av.rest_world(); anW=an.rest_world()
    anpar=an.parent; avpar=av.parent
    # anim local per frame
    def local_an(b,fr):
        nmx='mixamorig'+b
        pre,post=an.pre_post(nmx)
        p=an.byname[nmx][1]
        lcl=p.get('Lcl Rotation',[0,0,0])[:3]
        ch=anim.get(animname.get(nmx),{})
        vals=[]
        for i,ax in enumerate(('d|X','d|Y','d|Z')):
            k=('Lcl Rotation',ax)
            if k in ch:
                kt,kv=ch[k]; vals.append(interp(kt,kv,tmin+fr*T/fps))
            else: vals.append(lcl[i])
        q=euler_to_q(*d2r(vals),an.order(nmx))
        return qnorm(qmul(qmul(pre,q),post))
    # bones in hierarchy order needed: all bones in chain (incl. non-output ones? parents chain includes only output + hips). Use full list of mixamorig bones sorted by depth
    allb=[b[9:] for b in an.byname if b.startswith('mixamorig')]
    def depth(b):
        d=0;k='mixamorig'+b
        while k in an.parent: k=an.parent[k]; d+=1
        return d
    allb.sort(key=depth)
    res={b:[] for b in OUT_BONES}
    for fr in range(n):
        Wan={}; Wav={}
        for b in allb:
            nmx='mixamorig'+b
            loc=local_an(b,fr)
            par=an.parent.get(nmx)
            Wan[nmx]=qnorm(qmul(Wan[par],loc)) if par else loc
        for b in allb:
            nmx='mixamorig'+b
            Wd=qnorm(qmul(qmul(Wan[nmx],qinv(anW[nmx])),avW[nmx]))
            ch=CHILD.get(b)
            if ch and ('mixamorig'+ch) in av.byname and ('mixamorig'+ch) in an.byname:
                dAv=av.trans_dir('mixamorig'+ch); dAn=an.trans_dir('mixamorig'+ch)
                dd=qrot(Wd,dAv); dt=qrot(Wan[nmx],dAn)
                S=q_from_unit_vectors(vnorm(dd),vnorm(dt))
                Wd=qnorm(qmul(S,Wd))
            Wav[nmx]=Wd
        for b in OUT_BONES:
            nmx='mixamorig'+b
            par=av.parent.get(nmx)
            loc=qmul(qinv(Wav[par]),Wav[nmx]) if par and par in Wav else Wav[nmx]
            loc=qnorm(loc)
            if res[b] and sum(x*y for x,y in zip(loc,res[b][-1]))<0: loc=tuple(-x for x in loc)
            res[b].append(loc)
    return dur,n,res


def main():
    ap=argparse.ArgumentParser()
    ap.add_argument('--avatar',default='avatar.fbx')
    ap.add_argument('--motions',default='motions')
    ap.add_argument('--out',default='mocap.json')
    ap.add_argument('--skip',default='male_standing_pose',help='أسماء حركات تُتجاهل (مفصولة بفاصلة)')
    a=ap.parse_args()
    skip={s.strip().lower() for s in a.skip.split(',') if s.strip()}
    av=Rig(a.avatar)
    out={'fps':30,'format':'flat','avatarRest':{},'clips':{}}
    for b in OUT_BONES:
        q=av.rest_local('mixamorig'+b)
        out['avatarRest'][b.lower()]=[round(x,4) for x in q]
    files=sorted(f for f in os.listdir(a.motions) if f.lower().endswith('.fbx'))
    for f in files:
        stem=os.path.splitext(f)[0]
        name=stem.lower().replace(' ','_').replace('(','').replace(')','')
        while '__' in name: name=name.replace('__','_')
        name=name.strip('_')
        if name.endswith('_1'): name=name[:-2]+'_2'   # Talking (1).fbx
        if name in skip: continue
        path=os.path.join(a.motions,f)
        an=Rig(path)
        dur,n,res=convert_clip(av,an,path)
        bones={}
        for b,qs in res.items():
            key=b.lower()
            flat=[]
            for q in qs: flat+= [round(q[0],4),round(q[1],4),round(q[2],4),round(q[3],4)]
            bones[key]=flat
        out['clips'][name]={'dur':round(dur,4),'frames':n,'bones':bones}
        print('ok',name,'%.2fs'%dur,n,'frames')
    with open(a.out,'w') as fh: json.dump(out,fh,separators=(',',':'))
    print('written',a.out,os.path.getsize(a.out)//1024,'KB')

if __name__=='__main__':
    main()
