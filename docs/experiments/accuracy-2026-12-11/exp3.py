src=open('exp2.py').read();exec(src[:src.index("one=[c for c")])
Z=np.load('p2.npz');b=Z['hrdps fit'];gis=Z['GBM 4 models+GIS'];m4=Z['mean 4 fits']
ok=op&~np.isnan(b);t=d.t.values;st=d.station.values;idx={s:np.where(ok&(st==s))[0] for s in np.unique(st[ok])}
# A. learning curve: k days of local readings -> one shrunk site factor; score on the last 3 weeks
print('== A. days of local data (scored on final 21 days, same rows)')
last=t>t.max()-14*86400
def sfac(y,x,n0):
    x=np.maximum(x,.1);f=wmed(y/x,x);w=len(y)/(len(y)+n0);return f**w if f>0 else .3**w
def curve(base,lab):
  for days in (0,1,3,7,14):
    p=np.full(len(d),np.nan);R=np.random.RandomState(0)
    for s,i in idx.items():
        pre=i[t[i]<=t.max()-15*86400];te=i[last[i]]
        if len(pre)<250 or len(te)<150:continue
        if days==0:p[te]=base[te];continue
        ds=np.unique(t[pre]//86400);c=R.choice(ds,min(days,len(ds)),replace=False);q=pre[np.isin(t[pre]//86400,c)]
        p[te]=base[te]*sfac(o[q],base[q],12)
    a=~np.isnan(p);print(f'{lab:22s} {days:2d} random days: all {mae(p,a):.2f} windy {mae(p,a&windy):.2f} stations {len(np.unique(st[a]))}')
curve(b,'hrdps fit');curve(gis,'GBM 4 models+GIS')
# windiest days only
for days in (1,3,5):
    p=np.full(len(d),np.nan)
    for s,i in idx.items():
        pre=i[t[i]<=t.max()-15*86400];te=i[last[i]]
        if len(pre)<250 or len(te)<150:continue
        dm=pd.Series(gis[pre]).groupby(t[pre]//86400).mean().sort_values();c=dm.index[-days:];q=pre[np.isin(t[pre]//86400,c)]
        hrs=((t[q]/3600+d.lng.values[q]/15)%24);q=q[(hrs>=10)&(hrs<=16)]
        p[te]=gis[te]*sfac(o[q],gis[q],6)
    a=~np.isnan(p);print(f'GIS + {days} windy-forecast days, 10-16h only: all {mae(p,a):.2f} windy {mae(p,a&windy):.2f}')
# B. seen stations, hidden weeks: station history in GBM; plus live obs at lag
print('== B. at stations with history (hidden weeks)')
Q={'hrdps fit':np.full(len(d),np.nan)};
def put(n,te,v): Q.setdefault(n,np.full(len(d),np.nan))[te]=v
pos={(s,h):v for s,h,v in zip(st,t,o)}
Lg={L:np.array([pos.get((s,h-L*3600),np.nan) for s,h in zip(st,t)]) for L in (1,3,6,12,24)}
fp10={(s,h):v for s,h,v in zip(st,t,F.mean10.values)}
Lf={L:np.array([fp10.get((s,h-L*3600),np.nan) for s,h in zip(st,t)]) for L in Lg}
cats=pd.Series(st).astype('category').cat.codes.values
for f in range(4):
    tr=np.where(op&(W!=f))[0];te=np.where(op&(W==f))[0]
    ph=fitg('hrdps',tr);A=preg('hrdps',ph,tr);B=preg('hrdps',ph,te);put('hrdps fit',te,B)
    fa={s:sfac(o[tr][j],A[j],24) for s,j in pd.Series(range(len(tr))).groupby(st[tr]).indices.items()}
    sa=A*np.array([fa[s] for s in st[tr]]);sb=B*np.array([fa.get(s,1.) for s in st[te]]);put('station scale (live app)',te,sb)
    wts=pd.DataFrame({m:F[m+'_s10'].values for m in M});
    # out-of-fold style: station factor & station quantities from training weeks as features
    g=pd.DataFrame({'s':st[tr],'o':o[tr],'A':A}).groupby('s');E=pd.DataFrame({'mo':g.o.mean(),'p90':g.o.quantile(.9),'sd':g.o.std()});E['f']=pd.Series(fa)
    Ea=E.reindex(st[tr]).values;Eb=E.reindex(st[te]).values
    Xa=np.c_[F[nwp].values[tr],sa,Ea,d[['hrdps_u7','hrdps_v7','hrdps_u10','hrdps_v10']].values[tr]];Xb=np.c_[F[nwp].values[te],sb,Eb,d[['hrdps_u7','hrdps_v7','hrdps_u10','hrdps_v10']].values[te]]
    put('GBM 4 models+station',te,np.maximum(sb+gbm(Xa,o[tr]-sa,wt[tr],Xb),0))
    # per-station ridge/GBM with direction would go here: small GBM per station
    v=np.full(len(te),np.nan)
    C=np.c_[F[[m+x for m in M for x in('_s10','_s7')]].values,d[[m+x for m in M for x in('_u10','_v10','_u7','_v7')]].values,F[['hs','hc','hrdps_lr']].values]
    from sklearn.linear_model import Ridge
    from sklearn.preprocessing import StandardScaler
    for s in np.unique(st[te]):
        i=tr[st[tr]==s];jj=np.where(st[te]==s)[0]
        if len(i)<200:continue
        sc=StandardScaler().fit(C[i]);v[jj]=np.maximum(Ridge(alpha=300).fit(sc.transform(C[i]),o[i]).predict(sc.transform(C[te[jj]])),0)
    put('per-station ridge 4 models',te,v)
    for L in (1,3,6,12,24):
        Xl=np.c_[Xa,Lg[L][tr],Lf[L][tr]];Xm=np.c_[Xb,Lg[L][te],Lf[L][te]]
        put(f'GBM+station+obs {L}h old',te,np.maximum(sb+gbm(Xl,o[tr]-sa,wt[tr],Xm),0))
Q['avg GBM/ridge']=(Q['GBM 4 models+station']+Q['per-station ridge 4 models'])/2
rep(Q,ref='station scale (live app)')
# C. unseen site, neighbours' live anomalies
print('== C. hidden sites: neighbours live error, L h old')
ss=d[op].groupby('station')[['lat','lng','elev']].first();la,lo_=np.radians(ss.lat.values),np.radians(ss.lng.values)
D=6371*np.hypot(la[:,None]-la[None],(lo_[:,None]-lo_[None])*np.cos(.9));np.fill_diagonal(D,9e9);D[D<3]=9e9
tt=np.unique(t[ok]);ti={x:i for i,x in enumerate(tt)};si={s:i for i,s in enumerate(ss.index)}
E=np.full((len(tt),len(ss)),np.nan);r=np.where(ok)[0];I=np.array([ti[x] for x in t[r]]);J=np.array([si[s] for s in st[r]]);E[I,J]=np.log((o[r]+3)/(gis[r]+3))
An=E-np.nanmedian(E,0)
for L in(1,3,6,12):
  for R0 in(25,60):
    k=np.exp(-D/R0)*(D<200);e=np.roll(An,L,0);e[:L]=np.nan;w=~np.isnan(e);c=np.nan_to_num(e)@k.T/(w@k.T+.5);q=np.full(len(d),np.nan);q[r]=np.maximum((gis[r]+3)*np.exp(.6*c[I,J])-3,0)
    print(L,'h',R0,'km all',round(mae(q,ok),2),'windy',round(mae(q,ok&windy),2),'| without',round(mae(gis,ok),2),round(mae(gis,ok&windy),2))
