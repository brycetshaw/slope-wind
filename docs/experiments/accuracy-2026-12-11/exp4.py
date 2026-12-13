src=open('exp2.py').read();exec(src[:src.index("for g in range(5):")])
Z=np.load('p2.npz');fit0=Z['hrdps fit'];osn=d[op].station.unique()
# does the GIS model keep improving with more stations?
for fr in(.3,.6,1.):
  out=[]
  for rep_ in range(3 if fr<1 else 1):
    R=np.random.RandomState(rep_);keep=d.station.isin(R.choice(osn,int(fr*len(osn)),replace=False)).values
    p=np.full(len(d),np.nan)
    for g in range(5):
      for f in range(4):
        tr=np.where(op&keep&(G!=g)&(W!=f))[0];te=np.where(op&(G==g)&(W==f))[0]
        a=preg('hrdps',fitg('hrdps',tr),tr);b=preg('hrdps',fitg('hrdps',tr),te);c=nwp+small
        p[te]=np.maximum(b+gbm(np.c_[F[c].values[tr],a],o[tr]-a,wt[tr],np.c_[F[c].values[te],b],nl=8,it=300,leaf=int(800*fr)),0)
    a=~np.isnan(p);out.append((mae(p,a),mae(p,a&windy)))
  print(f'{int(fr*len(osn))} training stations (x0.8 in fold): all {np.mean([x[0] for x in out]):.2f} windy {np.mean([x[1] for x in out]):.2f}',flush=True)
# handheld style: N windy-forecast days, 10-16h
gis=Z['GBM 4 models+GIS'];t=d.t.values;st=d.station.values;ok=op&~np.isnan(fit0)
def sfac(y,x,n0):
    x=np.maximum(x,.1);f=wmed(y/x,x);w=len(y)/(len(y)+n0);return max(f,.2)**w
end=t.max();last=t>end-14*86400
for days in(0,1,3,5,10):
  p=np.full(len(d),np.nan)
  for s in np.unique(st[ok]):
    i=np.where(ok&(st==s))[0];pre=i[t[i]<=end-15*86400];te=i[last[i]]
    if len(pre)<250 or len(te)<150:continue
    if days==0:p[te]=gis[te];continue
    dm=pd.Series(gis[pre]).groupby(t[pre]//86400).mean().sort_values();c=dm.index[-days:];q=pre[np.isin(t[pre]//86400,c)]
    hrs=(t[q]/3600+d.lng.values[q]/15)%24;q=q[(hrs>=10)&(hrs<=16)]
    p[te]=gis[te]*(sfac(o[q],gis[q],6) if len(q) else 1)
  a=~np.isnan(p);print(f'handheld-like, {days} windy days 10-16h: all {mae(p,a):.2f} windy {mae(p,a&windy):.2f} n={len(np.unique(st[a]))}')
