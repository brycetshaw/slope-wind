"""Does the valley turn help on high ground? axis.valley_turn's hidden-station test, split by station elevation.

Run beside pairs.json and calib.json (the app's data/verify/) and axis_state.json (the ingest's state/axis.json):
python3 height_test.py <model>. A few seconds a model."""
import json,sys,zlib,numpy as np
p=json.load(open('pairs.json'));ax=json.load(open('axis_state.json'));cal=json.load(open('calib.json'));mk=sys.argv[1]
g=cal['models'][mk]['global'];g=g if g.get('ready') else {'lo':1600,'hi':2600,'wmax':0,'scale':1}
sm=lambda e:(lambda x:g['wmax']*x*x*(3-2*x))(min(1,max(0,(e-g['lo'])/(g['hi']-g['lo']))))
ad=lambda a,b:np.abs((a-b+180)%360-180)
T={}
for sid,m in p['models'][mk].items():
    s=p['stations'].get(sid);ob=p['obs'].get(sid);a=ax.get(sid)
    if not s or not a or s['elev'] is None or not ob: continue
    od={h:(x,d) for h,x,d in zip(ob['h'],ob['spd'],ob['dir'])}
    r=[(u,v,u7,v7,od[h][1]) for h,u,v,u7,v7 in zip(m['h'],m['u10'],m['v10'],m['u7'],m['v7']) if h in od and od[h][0] is not None and od[h][0]>=15 and od[h][1] is not None and None not in (u,v,u7,v7)]
    if len(r)<24: continue
    r=np.array(r,float);w=sm(s['elev']);U=r[:,0]+w*(r[:,2]-r[:,0]);V=r[:,1]+w*(r[:,3]-r[:,1])
    th=(np.degrees(np.arctan2(-U,-V))+360)%360;d=(a['axis']-th+90)%180-90
    T[sid]=(th,r[:,4],d,a['amp'],a['hmean'],s['elev'])
ids=sorted(T);grp={s:zlib.crc32(s.encode())%4 for s in ids}
S0=[None]+[round(float(np.quantile([T[s][3] for s in ids],q)),2) for q in(.25,.5,.75)];KS=np.round(np.arange(.2,1.01,.1),2)
lin=lambda a,b:(lambda x:np.clip((b-x)/(b-a),0,1))
ANG={'45-90':lin(45,90),'30-60':lin(30,60),'20-45':lin(20,45)}
OLD=(None,-2.,0.,2.)
base={s:np.median(ad(T[s][0],T[s][1])) for s in ids}

F=ANG['45-90'];rng=np.random.default_rng(1)
def fit(ids):
    pred=lambda s,k,s0:T[s][0]+k*(1 if s0 is None else min(1,T[s][3]/s0))*F(np.abs(T[s][2]))*T[s][2]
    E={(s,k,s0):np.median(ad(pred(s,k,s0),T[s][1])) for s in ids for k in KS for s0 in S0}
    gain=lambda s,r:base[s]-E[(s,r[0],r[1])] if r[2] is None or T[s][4]>=r[2] else 0.
    R=[(k,s0,h) for k in KS for s0 in S0 for h in OLD];G={}
    for q in range(4):
        r=max(R,key=lambda r:sum(gain(s,r) for s in ids if grp[s]!=q))
        for s in ids:
            if grp[s]==q:G[s]=gain(s,r)
    return G
def show(G,f):
    x=np.array([G[s] for s in G if f(s)])
    if len(x)<5:return f"n{len(x)}"
    b=[rng.choice(x,len(x)).mean() for _ in range(2000)]
    return f"n{len(x):3} {x.mean():5.1f} [{np.quantile(b,.05):5.1f},{np.quantile(b,.95):5.1f}] worse {int((x<-.5).sum()):2}"
A=fit(ids)
print("==",mk,"rule from all stations; gain (deg) with 90% range")
for lo,hi in((0,1300),(1300,1600),(1600,1900),(1900,2200),(2200,9999)):print(f"  {lo}-{hi} m",show(A,lambda s:lo<=T[s][5]<hi))
for c in(1500,1700,1900,2100):
    low=fit([s for s in ids if T[s][5]<c]);n=len(low)
    print(f"  cut {c}: above",show(A,lambda s:T[s][5]>=c),"| below, refitted",show(low,lambda s:True))
print("  above 1900 in a hollow (hmean>=2):",show(A,lambda s:T[s][5]>=1900 and T[s][4]>=2))
