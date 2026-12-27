"""Crosswind fade for the valley turn: axis.valley_turn's hidden-station test on 30 days of hourly pairs.

Run beside pairs.json and calib.json (the app's data/verify/) and axis_state.json (the ingest's state/axis.json):
python3 fade_test.py <model>. About 30 s a model."""
import json, sys, zlib, numpy as np
p=json.load(open('pairs.json')); ax=json.load(open('axis_state.json')); cal=json.load(open('calib.json')); mk=sys.argv[1]
g=cal['models'][mk]['global']; g=g if g.get('ready') else {'lo':1600,'hi':2600,'wmax':0,'scale':1}
sm=lambda e:(lambda x:g['wmax']*x*x*(3-2*x))(min(1,max(0,(e-g['lo'])/(g['hi']-g['lo']))))
ad=lambda a,b:np.abs((a-b+180)%360-180)
FAD={'now':lambda a:np.ones_like(a),'cos2':lambda a:np.cos(np.radians(a))**2,
 'lin30':lambda a:np.clip((90-a)/60,0,1),'lin45':lambda a:np.clip((90-a)/45,0,1),'lin60':lambda a:np.clip((90-a)/30,0,1)}
T={}
for sid,m in p['models'][mk].items():
    s=p['stations'].get(sid); ob=p['obs'].get(sid); a=ax.get(sid)
    if not s or not a or s['elev'] is None: continue
    od={h:(x,d) for h,x,d in zip(ob['h'],ob['spd'],ob['dir'])}
    r=[(u,v,u7,v7,od[h][1]) for h,u,v,u7,v7 in zip(m['h'],m['u10'],m['v10'],m['u7'],m['v7'])
       if h in od and od[h][0] is not None and od[h][0]>=15 and od[h][1] is not None and None not in (u,v,u7,v7)]
    if len(r)<24: continue
    r=np.array(r,float); w=sm(s['elev']); U=r[:,0]+w*(r[:,2]-r[:,0]); V=r[:,1]+w*(r[:,3]-r[:,1])
    th=(np.degrees(np.arctan2(-U,-V))+360)%360; d=(a['axis']-th+90)%180-90
    T[sid]=(th,r[:,4],d,a['amp'],a['hmean'],s['elev'])
ids=sorted(T); grp={s:zlib.crc32(s.encode())%4 for s in ids}
S0=[None]+[round(float(np.quantile([T[s][3] for s in ids],q)),2) for q in (.25,.5,.75)]; KS=np.round(np.arange(.2,1.01,.1),2); HM=(None,-2.,0.,2.)
base={s:np.median(ad(T[s][0],T[s][1])) for s in ids}
def pred(s,k,s0,f): th,o,d,amp,h,e=T[s]; return th+k*(1 if s0 is None else min(1,amp/s0))*FAD[f](np.abs(d))*d
print(f"== {mk} stations {len(ids)} model median err {np.median(list(base.values())):.1f}")
for f in FAD:
    E={(s,k,s0):np.median(ad(pred(s,k,s0,f),T[s][1])) for s in ids for k in KS for s0 in S0}
    cov=lambda s,h:h is None or T[s][4]>=h
    gain=lambda s,r:base[s]-E[(s,r[0],r[1])] if cov(s,r[2]) else 0.
    R=[(k,s0,h) for k in KS for s0 in S0 for h in HM]
    G={};P={}
    for q in range(4):
        r=max(R,key=lambda r:sum(gain(s,r) for s in ids if grp[s]!=q))
        for s in ids:
            if grp[s]==q: G[s]=gain(s,r) if cov(s,r[2]) else None; P[s]=pred(s,r[0],r[1],f) if cov(s,r[2]) else T[s][0]
    c=[s for s in ids if G[s] is not None]; x=np.array([G[s] for s in c]); hi=[G[s] for s in c if T[s][5]>=1900]; hv=[G[s] for s in c if T[s][5]>=1900 and T[s][4]>=0]
    e1=np.concatenate([ad(P[s],T[s][1]) for s in ids]); e0=np.concatenate([ad(T[s][0],T[s][1]) for s in ids]); dd=np.concatenate([np.abs(T[s][2]) for s in ids]); X=dd>=60; Y=dd>=75
    b=max(R,key=lambda r:sum(gain(s,r) for s in ids))
    print(f"{f:6} covered {len(c)} gain {x.mean():5.2f} worse {int((x<0).sum())} | >=1900m n{len(hi)} {np.mean(hi) if hi else 0:5.2f}, in valley n{len(hv)} {np.mean(hv) if hv else 0:5.2f} | cross>=60 mean err {e0[X].mean():.0f}->{e1[X].mean():.0f}, >=75 {e0[Y].mean():.0f}->{e1[Y].mean():.0f} (n{Y.sum()}) | hours off >90: {100*(e0>90).mean():.1f}%->{100*(e1>90).mean():.1f}% | rule k{b[0]} s0 {b[1]} hmin {b[2]}")
