import json,urllib.request,time,pandas as pd,numpy as np,sys
meta=[f['properties'] for f in json.load(open('asws/meta.json'))['features']]
cols=pd.read_csv('asws/SW_DailyArchive.csv',nrows=1).columns[1:]
m={x['LOCATION_ID']:x for x in meta};S=[(c.split()[0],c,m[c.split()[0]]) for c in cols if c.split()[0] in m]
print(len(cols),len(S),flush=True)
def get(model,a,b,S):
    out=[];n=10
    for i in range(0,len(S),n):
        q=S[i:i+n];u=("https://historical-forecast-api.open-meteo.com/v1/forecast?latitude="+",".join(f"{x[2]['LATITUDE']:.4f}" for x in q)+"&longitude="+",".join(f"{x[2]['LONGITUDE']:.4f}" for x in q)+"&elevation="+",".join(str(x[2]['ELEVATION']) for x in q)+f"&start_date={a}&end_date={b}&hourly=precipitation,temperature_2m,wind_speed_10m,relative_humidity_2m&models={model}&timezone=UTC")
        for k in range(5):
            try: r=json.load(urllib.request.urlopen(u,timeout=90));break
            except Exception as e: print(model,i,e,flush=True);time.sleep(65);r=None
        if r is None:continue
        for x,y in zip(q,r if isinstance(r,list) else [r]):
            h=pd.DataFrame(y['hourly']);h['id']=x[0];h['col']=x[1];h['elev']=x[2]['ELEVATION'];out.append(h)
        time.sleep(20)
    z=pd.concat(out);z['time']=pd.to_datetime(z.time);z.to_parquet(f'om_{model}_{a}.parquet');print(model,a,len(z),z.precipitation.notna().mean(),flush=True)
for mod in('gem_hrdps_continental','ecmwf_ifs025'): get(mod,'2025-11-01','2026-04-30',S)
get('gem_hrdps_continental','2026-10-26','2026-12-10',S)
