import rasterio,numpy as np,pandas as pd,math,os
from rasterio.windows import Window
from concurrent.futures import ThreadPoolExecutor
os.environ.update(GDAL_DISABLE_READDIR_ON_OPEN='EMPTY_DIR',CPL_VSIL_CURL_ALLOWED_EXTENSIONS='.tif',GDAL_HTTP_TIMEOUT='40',GDAL_HTTP_MAX_RETRY='3')
s=pd.read_parquet('d.parquet').drop_duplicates('station')[['station','lat','lng']]
def one(r):
    la=math.floor(r.lat/3)*3;lo=math.floor(r.lng/3)*3
    u=f"/vsicurl/https://esa-worldcover.s3.eu-central-1.amazonaws.com/v200/2021/map/ESA_WorldCover_10m_2021_v200_N{la:02d}W{-lo:03d}_Map.tif"
    try:
        with rasterio.open(u) as ds:
            a=ds.transform.a;dx=a*111320*math.cos(math.radians(r.lat));dy=a*110900
            cx=int((r.lng-ds.transform.c)/a);cy=int((ds.transform.f-r.lat)/a);hx=int(2000/dx)+1;hy=int(2000/dy)+1
            z=ds.read(1,window=Window(cx-hx,cy-hy,2*hx+1,2*hy+1),boundless=True,fill_value=0)
        yy,xx=np.mgrid[-hy:hy+1,-hx:hx+1];X=xx*dx;Y=-yy*dy;R=np.hypot(X,Y);az=np.degrees(np.arctan2(X,Y))%360;f={'station':r.station}
        for q in(50,150,500,2000):
            m=(R<=q)&(z>0)
            f[f'tree{q}']=(z[m]==10).mean();f[f'water{q}']=(z[m]==80).mean();f[f'open{q}']=np.isin(z[m],[30,60,70,90,100]).mean()
        for k in range(8):
            m=(abs((az-k*45+180)%360-180)<=22.5)&(R>20)&(R<=500)&(z>0);f[f'tsec{k}']=(z[m]==10).mean();w=(abs((az-k*45+180)%360-180)<=22.5)&(R>20)&(z>0);f[f'wsec{k}']=(z[w]==80).mean()
        return f
    except Exception as e: return {'station':r.station,'err':str(e)[:90]}
with ThreadPoolExecutor(8) as ex: o=list(ex.map(one,s.itertuples()))
o=pd.DataFrame(o);print(o.shape,o.get('err',pd.Series(dtype=str)).notna().sum(),o.get('err',pd.Series(dtype=str)).dropna().head(3).tolist());o.to_parquet('lc.parquet')
