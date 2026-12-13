import pandas as pd,numpy as np
A=pd.read_csv('asws/SW_DailyArchive.csv');A['t']=pd.to_datetime(A.iloc[:,0]);A=A[(A.t.dt.hour==16)&(A.t>='2025-11-01')&(A.t<='2026-04-30')].set_index('t').iloc[:,1:].apply(pd.to_numeric,errors='coerce')
def reg(id):
    b=int(id[0]);return {1:'Fraser/N interior',2:'Columbia/Kootenay',3:'South Coast/Island',4:'North'}[b]
P={}
for mod in('gem_hrdps_continental','ecmwf_ifs025'):
    z=pd.read_parquet(f'om_{mod}_2025-11-01.parquet')
    T=z.temperature_2m;RH=z.relative_humidity_2m.clip(5,100)
    tw=T*np.arctan(.151977*(RH+8.313659)**.5)+np.arctan(T+RH)-np.arctan(RH-1.676331)+.00391838*RH**1.5*np.arctan(.023101*RH)-4.686035
    z['sn']=z.precipitation*np.clip((1.5-T)/2,0,1);z['snw']=z.precipitation*np.clip((1.0-tw)/1.5,0,1)
    z['d']=(z.time-pd.Timedelta(hours=16,minutes=1)).dt.floor('D')+pd.Timedelta(days=1,hours=16)
    P[mod]=z.groupby(['col','d']).agg(pr=('precipitation','sum'),sn=('sn','sum'),snw=('snw','sum'),t=('temperature_2m','mean'),w=('wind_speed_10m','mean'),n=('precipitation','count'),elev=('elev','first'),id=('id','first')).reset_index()
R=[]
for mod,p in P.items():
    p=p[p.n>=23];s=A.stack().rename('swe').reset_index();s.columns=['t','col','swe'];s=s.sort_values(['col','t']);s['d1']=s.groupby('col').swe.diff();s['gap']=s.groupby('col').t.diff().dt.total_seconds()/86400
    q=p.merge(s[s.gap.round(2)==1],left_on=['col','d'],right_on=['col','t'],suffixes=('','_s'))
    q=q[(q.d1.abs()<150)&(q['t']<-0.5)]
    q['g']=q.d1.clip(lower=0);q['mod']=mod;q['reg']=q.id.map(reg);R.append(q)
Q=pd.concat(R);Q.to_parquet('snow.parquet')
for mod,q in Q.groupby('mod'):
    print('==',mod,'station-days',len(q),'stations',q.col.nunique())
    for v in('sn','snw'):
        e=q[v]-q.g;big=q.g>=10;f=q[v]>=10
        print(v,f"MAE {e.abs().mean():.1f} mm, bias {e.mean():+.1f}, r {q[v].corr(q.g):.2f}; days>=10mm: obs {big.mean():.1%}, MAE {e[big].abs().mean():.1f} bias {e[big].mean():+.1f}, hit {(big&f).sum()/big.sum():.2f} far {1-(big&f).sum()/f.sum():.2f} CSI {(big&f).sum()/(big|f).sum():.2f}")
    s=q.groupby('col').agg(reg=('reg','first'),elev=('elev','first'),m=('snw','sum'),o=('g','sum'),n=('g','size'));s=s[(s.n>=60)&(s.o>=100)];s['ratio']=s.m/s.o
    print('season total ratio model/pillow: n',len(s),s.ratio.describe(percentiles=[.1,.25,.5,.75,.9]).round(2).to_dict());print(s.groupby('reg').ratio.agg(['size','median']).round(2).to_string())
# does a site factor help? split season in alternate fortnights
q=Q[Q['mod']=='gem_hrdps_continental'].copy();q['b']=((q.d-q.d.min()).dt.days//14)%2
def fac(x): return (x.g.sum()+30)/(x.snw.sum()+30)
a=[]
for b in(0,1):
    f=q[q.b!=b].groupby('col').apply(fac,include_groups=False);y=q[q.b==b].copy();y['f']=y.col.map(f).fillna(1);y['gl']=q[q.b!=b].g.sum()/q[q.b!=b].snw.sum();a.append(y)
y=pd.concat(a);B=y.g>=10
for n,p in(('raw',y.snw),('global scale',y.snw*y.gl),('site factor',y.snw*y.f)):print(n,'MAE',round((p-y.g).abs().mean(),2),'big days',round((p-y.g)[B].abs().mean(),2),'bias',round((p-y.g).mean(),2))
e=Q[Q['mod']=='ecmwf_ifs025'][['col','d','snw']].merge(y,on=['col','d'],suffixes=('_e',''))
m=(e.snw_e+e.snw)/2;B=e.g>=10
for n,p in(('hrdps',e.snw),('ecmwf',e.snw_e),('mean',m),('mean x site',m*e.f)):print(n,'same rows MAE',round((p-e.g).abs().mean(),2),'r',round(p.corr(e.g),3),'big',round((p-e.g)[B].abs().mean(),2),'CSI10',round((B&(p>=10)).sum()/(B|(p>=10)).sum(),2))
for k in(3,7):
    e=e.sort_values(['col','d']);e['blk']=(e.d-e.d.min()).dt.days//k;g=e.groupby(['col','blk']).agg(g=('g','sum'),h=('snw','sum'),ec=('snw_e','sum'),n=('g','size'));g=g[(g.n==k)&(g.g>=15)]
    print(f'{k}-day totals with >=15 mm: n {len(g)} mean obs {g.g.mean():.0f} | MAE hrdps {(g.h-g.g).abs().mean():.1f} ecmwf {(g.ec-g.g).abs().mean():.1f} mean {((g.h+g.ec)/2-g.g).abs().mean():.1f} | within 30%: hrdps {((g.h/g.g-1).abs()<.3).mean():.0%} mean {(((g.h+g.ec)/2/g.g-1).abs()<.3).mean():.0%}')
