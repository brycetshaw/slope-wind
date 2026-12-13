import numpy as np,pandas as pd,time,zlib
from sklearn.ensemble import HistGradientBoostingRegressor as H
d=pd.read_parquet('d.parquet'); d=d[(d.spd<=200)&~((d.ogust.notna())&(d.spd>d.ogust*1.1+2))&(d.station!='eccc-WQS')].sort_values(['station','t']).reset_index(drop=True)
M=['hrdps','rdps','gdps','ecmwf']; K=3.6; o=d.spd.values
def sp(u,v): return np.hypot(u,v)*K
AZ=np.arange(0,360,10)
F=pd.DataFrame(index=d.index)
for m in M:
    F[m+'_s10']=sp(d[m+'_u10'],d[m+'_v10']);F[m+'_s7']=sp(d[m+'_u7'],d[m+'_v7']);F[m+'_g']=d[m+'_gust']*K if d[m+'_gust'].median()<12 else d[m+'_gust']
    F[m+'_lr']=(d[m+'_t2']-d[m+'_t7'])
    g=d.get('ground_'+m); F[m+'_dz']=d.elev-g if g is not None else np.nan
    dd=np.degrees(np.arctan2(d[m+'_u7']-d[m+'_u10'],d[m+'_v7']-d[m+'_v10']))
F['hrdps_t2']=d.hrdps_t2
F['spread']=F[[m+'_s10' for m in M]].std(axis=1); F['mean10']=F[[m+'_s10' for m in M]].mean(axis=1); F['mean7']=F[[m+'_s7' for m in M]].mean(axis=1)
hr=(d.t/3600+d.lng/15)%24; F['hs']=np.sin(hr*np.pi/12);F['hc']=np.cos(hr*np.pi/12)
nwp=list(F.columns)
T=['elev']+[f'{a}{q}' for a in('tpi','sd','pct') for q in(300,600,1200,2500,5000,10000,20000)]
for c in T: F[c]=d[c]
for lv in('10','7'):
    U=sum(d[m+'_u'+lv] for m in M)/4;V=sum(d[m+'_v'+lv] for m in M)/4
    fr=(np.degrees(np.arctan2(-U,-V))%360).values
    for l in 'nmfx':
        A=d[[f'hz_{l}_{a}' for a in AZ]].values; i=np.arange(len(d)); k=(np.rint(fr/10).astype(int))%36
        up=np.mean([A[i,(k+j)%36] for j in(-2,-1,0,1,2)],axis=0);dn=np.mean([A[i,(k+18+j)%36] for j in(-2,-1,0,1,2)],axis=0)
        cr=(A[i,(k+9)%36]+A[i,(k+27)%36])/2
        F[f'up{lv}{l}']=up;F[f'dn{lv}{l}']=dn;F[f'cr{lv}{l}']=cr
    r=np.radians(fr); F['sl'+lv]=-(d.dzdx*np.sin(r)+d.dzdy*np.cos(r))
for l in 'nmfx': F['hmean'+l]=d[[f'hz_{l}_{a}' for a in AZ]].mean(axis=1)
ter=[c for c in F.columns if c not in nwp]
# strict folds: ~100 km spatial blocks x whole weeks
blk=(np.floor(d.lat/1.0).astype(int).astype(str)+'_'+np.floor(d.lng/1.5).astype(int).astype(str))
ub=sorted(blk.unique()); rng=np.random.RandomState(0); rng.shuffle(ub); gm={b:i%5 for i,b in enumerate(ub)}; G=blk.map(gm).values
W=((d.t-d.t.min())//(7*86400)).values%4
op=d.open.values; n=d.groupby('station').t.transform('size').values; wt=1/n
raw10=F.hrdps_s10.values
k=np.clip((d.elev-1600)/1000,0,1);k=k*k*(3-2*k); raw=sp(d.hrdps_u10+k*(d.hrdps_u7-d.hrdps_u10),d.hrdps_v10+k*(d.hrdps_v7-d.hrdps_v10)).values
windy=(o>=20)|(raw>=20)|(raw10>=20)
def wmed(x,w):
    i=np.argsort(x);c=np.cumsum(w[i]);return x[i][np.searchsorted(c,c[-1]/2)]
def smooth(e,lo,hi,wm):
    k=np.clip((e-lo)/(hi-lo),0,1);return wm*k*k*(3-2*k)
el=d.elev.values
def fitg(m,tr):
    u,v,u7,v7=[d[m+x].values[tr] for x in('_u10','_v10','_u7','_v7')];e=el[tr];y=o[tr];w=wt[tr];best=None
    for lo in range(1000,2401,400):
        for hi in range(lo+800,4001,600):
            for wm in(.2,.4,.6,.8,1.):
                q=smooth(e,lo,hi,wm);s=sp(u+q*(u7-u),v+q*(v7-v));s=np.maximum(s,.1)
                a=wmed(y/s,w*s);L=np.sum(w*abs(a*s-y))
                if best is None or L<best[0]:best=(L,lo,hi,wm,a)
    return best[1:]
def preg(m,p,te):
    u,v,u7,v7=[d[m+x].values[te] for x in('_u10','_v10','_u7','_v7')];q=smooth(el[te],*p[:3]);return p[3]*sp(u+q*(u7-u),v+q*(v7-v))
