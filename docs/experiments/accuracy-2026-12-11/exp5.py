src=open('exp2.py').read();exec(src[:src.index("for g in range(5):")])
lc=pd.read_parquet('lc.parquet').drop(columns='err',errors='ignore').set_index('station');L=lc.reindex(d.station)
U=d.hrdps_u10.values;V=d.hrdps_v10.values;fr=np.degrees(np.arctan2(-U,-V))%360;k=np.rint(fr/45).astype(int)%8;i=np.arange(len(d))
L['tup']=L[[f'tsec{j}' for j in range(8)]].values[i,k];L['wup']=L[[f'wsec{j}' for j in range(8)]].values[i,k];L=L[[c for c in L if 'sec' not in c]]
s=d.groupby('station').agg(o=('spd','mean'),open=('open','first'));s['m']=pd.Series(raw10).groupby(d.station.values).mean();s['lf']=np.log((s.o+1)/(s.m+1))
s=s.join(lc).join(d.groupby('station')[['tpi600','tpi2500','elev']].first());print('corr of log site factor (obs/HRDPS), all stations n',len(s));print(s.drop(columns=['o','m','open']).corr(method='spearman').lf[['tree50','tree150','tree500','tree2000','water500','water2000','open150','open500','tpi600','tpi2500','elev']].round(2).to_string())
print('open stations only:',s[s.open][['lf','tree150','tree500','water2000','tpi600']].corr(method='spearman').lf.round(2).to_dict())
alls=n>=72;Lv=L.values
for nm,trn in(('train open',op),('train ALL',alls)):
  Q={}
  for g in range(5):
    for f in range(4):
      tr=np.where(trn&(G!=g)&(W!=f))[0];te=np.where(alls&(G==g)&(W==f))[0]
      a=preg('hrdps',fitg('hrdps',tr),tr);b=preg('hrdps',fitg('hrdps',tr),te)
      Q.setdefault('fit',np.full(len(d),np.nan))[te]=b
      for lab,ex in(('GIS terrain',None),('GIS terrain+land cover',Lv)):
        A=F[nwp+small].values;A=A if ex is None else np.c_[A,ex]
        Q.setdefault(lab,np.full(len(d),np.nan))[te]=np.maximum(b+gbm(np.c_[A[tr],a],o[tr]-a,wt[tr],np.c_[A[te],b],nl=8,it=300,leaf=800),0)
  for bn,base in(('open',op),('all stations',alls)): print('##',nm,'| scored on',bn);rep(Q,base,ref='fit')
