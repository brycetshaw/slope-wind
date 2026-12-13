src=open('exp2.py').read();exec(src[:src.index("one=[c for c")])
Z=np.load('p2.npz');fit=Z['hrdps fit'];gis=Z['GBM 4 models+GIS'];t=d.t.values;st=d.station.values;ok=op&~np.isnan(fit)
blk=(np.floor(d.lat/1.0).astype(int).astype(str)+'_'+np.floor(d.lng/1.5).astype(int).astype(str)).values
def sfac(y,x,n0):
    x=np.maximum(x,.1);f=wmed(y/x,x);w=len(y)/(len(y)+n0);return max(f,.2)**w
end=t.max();last=t>end-14*86400
def run(base,days):
  p=np.full(len(d),np.nan)
  for s in np.unique(st[ok]):
    i=np.where(ok&(st==s))[0];pre=i[t[i]<=end-15*86400];te=i[last[i]]
    if len(pre)<250 or len(te)<150:continue
    if days==0:p[te]=base[te];continue
    dm=pd.Series(gis[pre]).groupby(t[pre]//86400).mean().sort_values();c=dm.index[-days:];q=pre[np.isin(t[pre]//86400,c)]
    hrs=(t[q]/3600+d.lng.values[q]/15)%24;q=q[(hrs>=10)&(hrs<=16)]
    p[te]=base[te]*(sfac(o[q],base[q],6) if len(q) else 1)
  return p
def ps(p,m):
    a=m&~np.isnan(p);return pd.Series(abs(p-o)[a]).groupby(st[a]).mean()
B=pd.Series(blk).groupby(st).first()
def boot(x,y):
    j=x.index.intersection(y.index);g=pd.DataFrame({'x':x[j],'y':y[j],'b':B[j]});bs=g.b.unique();G={b:v[['x','y']].values for b,v in g.groupby('b')};R=np.random.RandomState(0);r=[]
    for _ in range(2000):
        z=np.concatenate([G[b] for b in R.choice(bs,len(bs))]).mean(0);r.append(z[1]/z[0]-1)
    return f"{g.y.mean()/g.x.mean()-1:+.1%} [{np.percentile(r,2.5):+.1%},{np.percentile(r,97.5):+.1%}] better at {(g.y<g.x).mean():.0%} of {len(g)}"
for nm,base in(('HRDPS fit',fit),('learned+terrain',gis)):
  b0=run(base,0);w0=ps(b0,windy);print(nm,'0 days per-station windy',w0.mean().round(2),'pooled',round(mae(b0,~np.isnan(b0)&windy),2))
  for k in(1,3,5,10):
    p=run(base,k);w=ps(p,windy);print(f'  {k} windy days: per-station {w.mean():.2f} pooled {mae(p,~np.isnan(p)&windy):.2f} | per-station change {boot(w0,w)}')
