import sqlite3, math, numpy as np, pandas as pd, rasterio, qc
from rasterio.windows import Window
c=sqlite3.connect('v.sqlite')
st=pd.read_sql("select * from station",c)
T0=1792972800  # 2026-10-26
obs=pd.read_sql("select station,t,spd,dir,gust ogust,temp,hs from obs where spd is not null and t>=%d"%(T0-1800),c)
obs['h']=((obs.t/3600).round()*3600).astype('int64'); obs['d']=(obs.t-obs.h).abs()
obs=obs[obs.d<=1800].sort_values('d').drop_duplicates(['station','h']).drop(columns=['t','d']).rename(columns={'h':'t'})
fa=pd.read_sql("select model,t,station,u10,v10,u7,v7,gust,t2,t7,z7,cape,tp850 from fc_arch",c)
pairs=fa.merge(obs,on=['station','t'])
rows=[(r.model,r.station,r.t,-1,r.u10,r.v10,r.u7,r.v7,r.gust,r.spd) for r in pairs.itertuples()]
rows=[tuple(None if isinstance(x,float) and math.isnan(x) else x for x in r) for r in rows]
fl=qc.flags(rows); print('qc',qc.summary(fl))
o=obs[obs.t.isin(fa.t.unique())].copy()
bad=qc.mask(o.station.values,o.t.values,fl); o=o[~bad]; o.loc[o.spd<qc.ZERO_KMH,'spd']=0
w=None
for m in ['hrdps','rdps','gdps','ecmwf']:
    x=fa[fa.model==m].drop(columns='model').rename(columns={k:f'{m}_{k}' for k in ['u10','v10','u7','v7','gust','t2','t7','z7','cape','tp850']})
    w=x if w is None else w.merge(x,on=['t','station'])
hg=pd.read_sql("select station,model,avg(hgt) g from fc where hgt is not null group by 1,2",c).pivot(index='station',columns='model',values='g').add_prefix('ground_').reset_index()
d=o.merge(w,on=['station','t']).merge(st[['id','name','lat','lng','elev','network']],left_on='station',right_on='id').merge(hg,on='station',how='left')
d=d[d.elev.notna()&d.hrdps_u10.notna()]
# terrain
ds=rasterio.open('dem90.tif'); gt=ds.transform; R=6378137.
AZ=np.arange(0,360,10.); rec=[]
for s in d.drop_duplicates('station').itertuples():
    res=gt.a*math.cos(math.radians(s.lat)); halo=int(20000/res)+2
    cx=int((math.radians(s.lng)*R-gt.c)/gt.a); cy=int((R*math.log(math.tan(math.pi/4+math.radians(s.lat)/2))-gt.f)/gt.e)
    if not(halo<=cx<ds.width-halo and halo<=cy<ds.height-halo): continue
    z=ds.read(1,window=Window(cx-halo,cy-halo,2*halo+1,2*halo+1)).astype(float); z[z<-1000]=np.nan
    z0=z[halo,halo]
    if not np.isfinite(z0): continue
    yy,xx=np.mgrid[-halo:halo+1,-halo:halo+1]; rr=np.hypot(xx,yy)*res
    f={'station':s.station,'dem':z0,'dem_err':s.elev-z0}
    for q in (300,600,1200,2500,5000,10000,20000):
        m=rr<=q; zz=z[m]; f[f'tpi{q}']=z0-np.nanmean(zz); f[f'sd{q}']=np.nanstd(zz); f[f'pct{q}']=np.nanmean(zz<z0)
    gy,gx=np.gradient(z[halo-2:halo+3,halo-2:halo+3],res); f['dzdx']=gx[2,2]; f['dzdy']=-gy[2,2]
    for lab,(a,b) in {'n':(90,500),'m':(300,2000),'f':(1000,8000),'x':(2000,20000)}.items():
        dd=np.arange(a,b,res)
        for az in AZ:
            x=np.rint(halo+np.sin(np.radians(az))*dd/res).astype(int); y=np.rint(halo-np.cos(np.radians(az))*dd/res).astype(int)
            f[f'hz_{lab}_{int(az)}']=np.nanmax(np.degrees(np.arctan((z[y,x]-z0-5)/dd)))
    rec.append(f)
t=pd.DataFrame(rec); print('terrain',t.shape)
d=d.merge(t,on='station')
n=d.groupby('station').spd.agg(n='size',share=lambda v:(v>=20).mean())
op=n.index[(n.n>=72)&(n.share>=.02)]; d['open']=d.station.isin(op)
print(len(d),d.station.nunique(),'open',len(op)); d.to_parquet('d.parquet')
