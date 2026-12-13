exec(open('base.py').read())
P={}
def put(n,te,v): P.setdefault(n,np.full(len(d),np.nan))[te]=v
def mae(p,m): return np.sum(wt[m]*abs(p[m]-o[m]))/wt[m].sum()
def rep(P,base=op,ref='hrdps fit'):
    e0=None
    for n,p in P.items():
        a=base&~np.isnan(p); sm=d[a].assign(p=p[a]).groupby('station')[['p','spd']].mean()
        tp=((p>=20)&(o>=20)&a).sum()
        # paired station bootstrap vs ref on windy
        e=pd.Series(abs(p-o)[a&windy]).groupby(d.station.values[a&windy]).mean()
        if n==ref:e0=e
        ci=''
        if e0 is not None and n!=ref:
            df=(e-e0).dropna().values;r=np.random.RandomState(1);bs=[r.choice(df,len(df)).mean() for _ in range(1000)];ci=f"d_windy/stn {df.mean():+.2f} [{np.percentile(bs,2.5):+.2f},{np.percentile(bs,97.5):+.2f}] better {np.mean(df<0):.0%}"
        print(f"{n:26s} all {mae(p,a):5.2f} windy {mae(p,a&windy):5.2f} bias {np.average(p[a]-o[a],weights=wt[a]):5.2f} r {np.corrcoef(p[a],o[a])[0,1]:.2f} CSI20 {tp/(((p>=20)|(o>=20))&a).sum():.2f} far {1-tp/((p>=20)&a).sum():.2f} site-r {sm.corr().iloc[0,1]:.2f} {ci}")
def gbm(X,y,w,Xt,leaf=300,it=250,nl=15,loss='absolute_error',l2=5):
    return H(loss=loss,max_iter=it,learning_rate=.05,max_leaf_nodes=nl,min_samples_leaf=leaf,l2_regularization=l2,max_features=.3,random_state=0).fit(X,y,sample_weight=w*1000).predict(Xt)
one=[c for c in nwp if c.startswith('hrdps')]+['hs','hc']
small=['elev','hrdps_dz','tpi300','tpi600','tpi2500','tpi10000','sd600','sd2500','sd10000','pct1200','pct5000','hmeann','hmeanm','hmeanf','up10m','up10f','dn10f','cr10f','up7f','dn7f','cr7f','sl10']
put('hrdps 10m',np.arange(len(d)),raw10);P['hrdps fit']=np.full(len(d),np.nan)
for g in range(5):
    for f in range(4):
        trm=op&(G!=g)&(W!=f);te=np.where(op&(G==g)&(W==f))[0];tr=np.where(trm)[0]
        if not len(te):continue
        fp={m:fitg(m,tr) for m in M};a={m:preg(m,fp[m],tr) for m in M};b={m:preg(m,fp[m],te) for m in M}
        put('hrdps fit',te,b['hrdps'])
        put('mean 4 fits',te,np.mean([b[m] for m in M],0))
        # two-level: static site factor learned from terrain (one row per station)
        s=d.station.values[tr];A=pd.DataFrame({'s':s,'o':o[tr],'p':a['hrdps']}).groupby('s')[['o','p']].mean();fac=np.log((A.o+1)/(A.p+1))
        first=d.groupby('station').head(1).index; stX=F.loc[first].set_index(d.station[first])
        stat=['elev','hrdps_dz']+[c for c in T if c!='elev']+['hmeann','hmeanm','hmeanf','hmeanx']
        from sklearn.ensemble import ExtraTreesRegressor
        X=stX[stat].fillna(0);et=ExtraTreesRegressor(600,min_samples_leaf=5,max_features=.4,random_state=0,n_jobs=-1).fit(X.loc[fac.index],fac)
        lf=pd.Series(et.predict(X),index=X.index);put('site factor (GIS)',te,b['hrdps']*np.exp(.8*lf.reindex(d.station[te]).values))
        # residual GBMs on top of fit
        def res(cols,base_tr,base_te,**k):
            Xa=np.c_[F[cols].values[tr],base_tr];Xb=np.c_[F[cols].values[te],base_te];return np.maximum(base_te+gbm(Xa,o[tr]-base_tr,wt[tr],Xb,**k),0)
        put('GBM hrdps+GIS',te,res(one+small,a['hrdps'],b['hrdps']))
        ma=np.mean([a[m] for m in M],0);mb=np.mean([b[m] for m in M],0)
        put('GBM 4 models',te,res(nwp,a['hrdps'],b['hrdps']))
        put('GBM 4 models+GIS',te,res(nwp+small,a['hrdps'],b['hrdps'],nl=8,it=300,leaf=800))
put('avg(GBM4+GIS, site)',np.arange(len(d)),(P['GBM 4 models+GIS']+P['site factor (GIS)'])/2)
# oracles: true static factor per station; how much of the error is static
b=P['hrdps fit'];orc=np.full(len(d),np.nan);orm=orc.copy()
for s,i in d[op].groupby('station').indices.items():
    i=np.where(op)[0][i]; x=np.maximum(b[i],.1);orc[i]=wmed(o[i]/x,x)*x; 
P['ORACLE hrdps+true factor']=orc
m4=P['mean 4 fits']
for s,i in d[op].groupby('station').indices.items():
    i=np.where(op)[0][i]; x=np.maximum(m4[i],.1);orm[i]=wmed(o[i]/x,x)*x
P['ORACLE 4mean+true factor']=orm
rep(P);np.savez('p2.npz',**P)
print('stations open',d[op].station.nunique())
