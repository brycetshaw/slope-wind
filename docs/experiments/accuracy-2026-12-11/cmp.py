import json
src=open('exp2.py').read();exec(src[:src.index("one=[c for c")])
from sklearn.linear_model import Ridge
from sklearn.preprocessing import StandardScaler
C=np.c_[F[[m+x for m in M for x in('_s10','_s7')]].values,d[[m+x for m in M for x in('_u10','_v10','_u7','_v7')]].values,F[['hs','hc','hrdps_lr']].values]
H1=np.c_[F[['hrdps_s10','hrdps_s7']].values,d[['hrdps_u10','hrdps_v10','hrdps_u7','hrdps_v7']].values,F[['hs','hc','hrdps_lr']].values]
st=d.station.values
def run(X,al=300):
    v=np.full(len(d),np.nan)
    for s,i in d[op].groupby('station').indices.items():
        i=np.where(op)[0][i]
        for f in range(4):
            a=i[W[i]!=f];b=i[W[i]==f]
            if len(a)<200 or not len(b):continue
            sc=StandardScaler().fit(X[a]);v[b]=np.maximum(Ridge(alpha=al).fit(sc.transform(X[a]),o[a]).predict(sc.transform(X[b])),0)
    return v
r4,r1=run(C),run(H1)
cal=json.load(open('../calib.json'))['models']
def live(m,s):
    q=cal[m]['stations'].get(s)
    if not q or not q.get('ready'):return None
    e=q['mae'];k={'pow':'cv_pow_windy','arrow':'cv_arrow_windy','scale':'cv_station_windy'}.get(q.get('speed'))
    return e.get(k) if k else e.get('cv_global_windy')
R=[]
for s in d[op].station.unique():
    i=(st==s)&windy&~np.isnan(r4)
    if i.sum()<24:continue
    R.append((s,abs(r4-o)[i].mean(),abs(r1-o)[i].mean(),live('hrdps',s),min([x for x in (live(m,s) for m in M) if x] or [np.nan])))
R=pd.DataFrame(R,columns=['s','ridge4','ridge_hrdps','live_hrdps','live_bestmodel']).dropna().set_index('s')
print(len(R));print(R.mean().round(2),R.median().round(2));
for c in('ridge_hrdps','live_hrdps','live_bestmodel'):print('ridge4 better than',c,(R.ridge4<R[c]).mean().round(2))
# distribution of live raw obs beyond 200, all stations
import sqlite3
c=sqlite3.connect('v.sqlite');print(c.execute("select station,count(*),max(spd),max(gust) from obs where spd>200 or gust>300 group by 1").fetchall())
