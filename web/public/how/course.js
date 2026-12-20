// The how-it-works course: figures and lesson progress. Served at /how/ (external file for the site's CSP).
new MutationObserver(()=>{for(const c of document.querySelectorAll('.stack td:not([data-l])')){let i=0,p=c;while(p=p.previousElementSibling)i+=p.colSpan;c.dataset.l=c.closest('table').rows[0].cells[i]?.textContent||''}}).observe(document,{childList:true,subtree:true});
{
const $=id=>document.getElementById(id);
const DIRS=["N","NNE","NE","ENE","E","ESE","SE","SSE","S","SSW","SW","WSW","W","WNW","NW","NNW"];
const compass=d=>DIRS[Math.round(((d%360)+360)%360/22.5)%16];
const clamp=(x,a,b)=>Math.min(b,Math.max(a,x));
const cssv=n=>`var(${n})`;
const watch=(el,fn)=>{const ro=new ResizeObserver(()=>fn());ro.observe(el);return ro};

/* ---------- lessons nav + progress ---------- */
const lessons=[...document.querySelectorAll('.lesson')];
let done=new Set();
try{done=new Set(JSON.parse(localStorage.getItem('swc-done')||'[]'))}catch(e){}
const save=()=>{try{localStorage.setItem('swc-done',JSON.stringify([...done]))}catch(e){}};
const toc=$('toc');
toc.innerHTML=lessons.map((s,i)=>`<a href="#${s.id}" data-id="${s.id}">${i+1}. ${s.dataset.t}</a>`).join('');
const paint=()=>{for(const a of toc.querySelectorAll('a'))a.classList.toggle('done',done.has(a.dataset.id));for(const b of document.querySelectorAll('.done-btn')){const on=done.has(b.dataset.id);b.setAttribute('aria-pressed',on);b.textContent=on?'Done':'Mark as done'}};
for(const s of lessons){const b=document.createElement('button');b.className='done-btn';b.dataset.id=s.id;b.type='button';b.addEventListener('click',()=>{done.has(s.id)?done.delete(s.id):done.add(s.id);save();paint()});s.querySelector('.lhead').appendChild(b)}
paint();

/* ---------- hero: the app's maths on a synthetic massif ---------- */
const GW=300,GH=200,CELL=45;
const Z=new Float32Array(GW*GH),DE=new Float32Array(GW*GH),DN=new Float32Array(GW*GH),SL=new Float32Array(GW*GH),HS=new Float32Array(GW*GH);
const ca=Math.cos(-0.6),sa=Math.sin(-0.6);
for(let y=0;y<GH;y++)for(let x=0;x<GW;x++){
 const X=x*CELL/1000,Y=(GH-1-y)*CELL/1000,dx=X-6.4,dy=Y-4.4,r1=dx*ca+dy*sa,r2=-dx*sa+dy*ca;
 let z=1150+70*X+55*Y+1300*Math.exp(-(r1*r1)/(2*3.6*3.6)-(r2*r2)/(2*1.1*1.1));
 z+=1000*Math.exp(-((X-11)**2+(Y-6.6)**2)/3.0)+800*Math.exp(-((X-2.4)**2+(Y-7.6)**2)/2.2)+650*Math.exp(-((X-11.2)**2+(Y-1.4)**2)/2.0);
 z+=90*Math.sin(X*0.9+0.5)*Math.cos(Y*0.8)+14*Math.sin(X*4.1+Y*3.3);
 const lake=Math.exp(-((X-2.6)**2)/1.6-((Y-1.6)**2)/0.9);
 Z[y*GW+x]=lake>0.35?1240:z;
}
for(let y=0;y<GH;y++)for(let x=0;x<GW;x++){
 const g=(xx,yy)=>Z[clamp(yy,0,GH-1)*GW+clamp(xx,0,GW-1)];
 const a=g(x-1,y-1),b=g(x,y-1),c=g(x+1,y-1),d=g(x-1,y),f=g(x+1,y),gg=g(x-1,y+1),h=g(x,y+1),i=g(x+1,y+1);
 const zx=((c+2*f+i)-(a+2*d+gg))/(8*CELL),zy=((a+2*b+c)-(gg+2*h+i))/(8*CELL),m=Math.hypot(zx,zy),k=y*GW+x;
 SL[k]=Math.atan(m)*180/Math.PI;DE[k]=m>0?-zx/m:0;DN[k]=m>0?-zy/m:0;
 const az=315*Math.PI/180,al=Math.PI/4;
 HS[k]=clamp((-zx*Math.sin(az)*Math.cos(al)-zy*Math.cos(az)*Math.cos(al)+Math.sin(al))/Math.sqrt(zx*zx+zy*zy+1),0,1);
}
const off=document.createElement('canvas');off.width=GW;off.height=GH;
const octx=off.getContext('2d'),img=octx.createImageData(GW,GH);
const cv=$('hcv'),ctx=cv.getContext('2d');
const NEU=[.8,.8,.8],LEFT=[.93,.47,.08],RIGHT=[0,.58,.55];
// the app's colours from straight upslope to straight downslope, at the minimum wind and at full strength: a copy of web/src/lib/slopecolor.ts (its spec compares them)
const WEAK=[[0,0.752,0.302],[0.511,0.726,0],[0.737,0.717,0],[0.901,0.699,0],[0.985,0.612,0],[1,0.496,0.201],[1,0.413,0.37],[1,0.36,0.546],[0.956,0.36,0.733],[0.862,0.404,0.9],[0.725,0.477,1],[0.571,0.557,1],[0.404,0.61,1]];
const STRONG=[[0,0.48,0.182],[0.335,0.482,0],[0.533,0.518,0],[0.694,0.535,0],[0.737,0.453,0],[0.716,0.309,0],[0.761,0,0.077],[0.719,0,0.32],[0.68,0.019,0.491],[0.601,0.127,0.641],[0.495,0.198,0.759],[0.353,0.265,0.831],[0.072,0.336,0.847]];
const mix=(a,b,t)=>[a[0]+(b[0]-a[0])*t,a[1]+(b[1]-a[1])*t,a[2]+(b[2]-a[2])*t];
const div=(v,neg,pos)=>{const t=clamp(v/40,-1,1);return t>=0?mix(NEU,pos,t**0.75):mix(NEU,neg,(-t)**0.75)};
const smooth=(a,b,x)=>{const t=clamp((x-a)/(b-a),0,1);return t*t*(3-2*t)};
const FLATDEG=4; // flat ground below this slope, as the app's default
const MINW=15,FULLW=40,strength=v=>clamp((v-MINW)/(FULLW-MINW),0,1),onset=v=>smooth(.8*MINW,MINW+.2*(FULLW-MINW),v);
const solid=v=>{const faint=.08*clamp(v/MINW,0,1);return faint+(.55+.45*strength(v)-faint)*onset(v)};
const hue=(deg,s)=>{const x=deg/180*(WEAK.length-1),i=Math.min(WEAK.length-2,Math.floor(x));return mix(mix(WEAK[i],WEAK[i+1],x-i),mix(STRONG[i],STRONG[i+1],x-i),s)};
const offUp=(up,v)=>v>.01?Math.acos(clamp(up/v,-1,1))*180/Math.PI:0;
const rgb=(c,a=1)=>`rgba(${c.map(v=>Math.round(v*255)).join()},${a.toFixed(2)})`;
// the kite filter against the wind: sine of the steepest slope for v km/h blowing down it (a copy of web/src/lib/upwind.ts at the defaults; its spec compares them)
const upSin=v=>{const s=d=>Math.sin(d*Math.PI/180);return v>=70?0:v>=25?s(15)*(70*70-v*v)/(70*70-25*25):s(25)-(s(25)-s(15))*(v/25)**2};
const H={dir:250,spd:28,mode:'up',filt:false};
const wuv=()=>{const r=H.dir*Math.PI/180;return[-H.spd*Math.sin(r),-H.spd*Math.cos(r)]};
function hrender(){
 const[u,v]=wuv(),D=img.data;
 for(let k=0;k<GW*GH;k++){
  const de=DE[k],dn=DN[k],up=-(u*de+v*dn),cr=-u*dn+v*de,flat=SL[k]<FLATDEG,byAngle=H.mode!=='cross',ang=flat?0:offUp(up,H.spd);
  let col=byAngle?hue(ang,strength(H.spd)):flat?mix(NEU,hue(0,.5),clamp(H.spd/40,0,1)**0.75):div(cr,RIGHT,LEFT);
  let a=byAngle?.9*solid(H.spd):1,light=byAngle?.72+.39*HS[k]:.45+.75*HS[k];
  if(H.filt){const windOk=H.spd>=15&&H.spd<=70;const ok=flat?windOk:windOk&&((SL[k]>=5&&SL[k]<=25&&H.spd>0&&up/H.spd>=0.5)||Math.sin(SL[k]*Math.PI/180)<=upSin(Math.max(0,-up)));if(!ok&&!(byAngle&&H.spd<MINW)){col=mix(col,[.93,.93,.93],.82);a=.55*(byAngle?onset(H.spd):1);light=.45+.75*HS[k]}}
  const x=k%GW,y=(k/GW)|0,band=Math.floor(Z[k]/200);
  const cont=(x+1<GW&&Math.floor(Z[k+1]/200)!==band)||(y+1<GH&&Math.floor(Z[k+GW]/200)!==band);
  const paper=.95*(.8+.25*HS[k])*(1-a),line=(cont?.78:1)*255; // the colour lies over a pale relief map
  for(let c=0;c<3;c++)D[4*k+c]=clamp((Math.min(1,col[c]*light)*a+paper)*line,0,255);
  D[4*k+3]=255;
 }
 octx.putImageData(img,0,0);hdraw();
}
function hdraw(){
 const r=cv.getBoundingClientRect(),dpr=Math.min(2,window.devicePixelRatio||1),W=Math.round(r.width*dpr),Hh=Math.round(r.height*dpr);
 if(!W||!Hh)return;
 if(cv.width!==W||cv.height!==Hh){cv.width=W;cv.height=Hh}
 ctx.imageSmoothingEnabled=true;ctx.drawImage(off,0,0,W,Hh);
 const[u,v]=wuv(),s=Math.hypot(u,v);if(s<1)return;
 const step=Math.max(70,W/9)*1,L=Math.min(34,10+s*0.6)*dpr,ux=u/s,uy=-v/s;
 ctx.strokeStyle='rgba(15,37,54,.75)';ctx.fillStyle='rgba(15,37,54,.75)';ctx.lineWidth=2*dpr;
 for(let y=step/2;y<Hh;y+=step)for(let x=step/2;x<W;x+=step){
  const x0=x-ux*L/2,y0=y-uy*L/2,x1=x+ux*L/2,y1=y+uy*L/2;
  ctx.beginPath();ctx.moveTo(x0,y0);ctx.lineTo(x1,y1);ctx.stroke();
  const hx=7*dpr;ctx.beginPath();ctx.moveTo(x1,y1);ctx.lineTo(x1-ux*hx-uy*hx*.55,y1-uy*hx+ux*hx*.55);ctx.lineTo(x1-ux*hx+uy*hx*.55,y1-uy*hx-ux*hx*.55);ctx.closePath();ctx.fill();
 }
}
function hread(ev){
 const r=cv.getBoundingClientRect(),x=Math.floor((ev.clientX-r.left)/r.width*GW),y=Math.floor((ev.clientY-r.top)/r.height*GH);
 if(x<0||y<0||x>=GW||y>=GH)return;
 const k=y*GW+x,[u,v]=wuv(),up=-(u*DE[k]+v*DN[k]),cr=-u*DN[k]+v*DE[k],asp=(Math.atan2(DE[k],DN[k])*180/Math.PI+360)%360;
 const z=Math.round(Z[k]/10)*10;
 if(SL[k]<FLATDEG){$('hread').textContent=`${z.toLocaleString()} m, flat: total wind ${Math.round(H.spd)} km/h from ${compass(H.dir)} (green).`;return}
 $('hread').textContent=`${z.toLocaleString()} m, ${Math.round(SL[k])}° ${compass(asp)}-facing. Wind ${Math.round(H.spd)} km/h from ${compass(H.dir)}: ${Math.abs(Math.round(up))} km/h ${up>=0?'upslope':'downslope'}, ${Math.abs(Math.round(cr))} km/h across from the ${cr>=0?'left':'right'}.`;
}
cv.addEventListener('pointermove',hread);cv.addEventListener('pointerdown',hread);
const hleg=()=>{$('hleg').innerHTML=H.mode==='up'
 ?`<span class="scale">up the slope, or flat <i class="ramp" style="background:linear-gradient(90deg,${STRONG.map((_,i)=>rgb(hue(i*15,.5))).join()})"></i> down the slope (red = across)</span><span class="scale">0 <i class="ramp" style="background:linear-gradient(90deg,${[...Array(21)].map((_,i)=>rgb(hue(0,strength(i*2)),solid(i*2))).join()}),#efeade"></i> 40+ km/h total wind (nearly clear below 15)</span>`
 :`<span>from the right</span><span class="ramp" style="background:linear-gradient(90deg,#00948c,#cccccc,#ed7814)"></span><span>from the left</span><span><span class="sw" style="background:${rgb(hue(0,.5))}"></span>flat, by total wind</span>`};
const hsync=()=>{$('hdirO').textContent=`${H.dir}° ${compass(H.dir)}`;$('hspdO').textContent=`${H.spd} km/h`;hleg();hrender()};
$('hdir').addEventListener('input',e=>{H.dir=+e.target.value;hsync()});
$('hspd').addEventListener('input',e=>{H.spd=+e.target.value;hsync()});
$('hmode').addEventListener('change',e=>{H.mode=e.target.value;hsync()});
$('hfilt').addEventListener('click',e=>{H.filt=!H.filt;e.currentTarget.setAttribute('aria-pressed',H.filt);hsync()});
watch($('hmap'),hdraw);hsync();

/* ---------- lesson 3: terrain under each model grid ---------- */
const prof=[];for(let i=0;i<=600;i++){const x=i/10;let z=1500+800*Math.sin(2*Math.PI*x/17+0.3)+450*Math.sin(2*Math.PI*x/6.1+1.2)+260*Math.sin(2*Math.PI*x/2.3+0.4)+120*Math.sin(2*Math.PI*x/0.95+2.1);prof.push([x,Math.max(z,720)])}
let si=220;for(let i=220;i<=380;i++)if(prof[i][1]>prof[si][1])si=i;
const station=prof[si];
const MODS=[["hrdps","HRDPS",2.5],["rrfs","RRFS",3],["rdps","RDPS",10],["gdps","GDPS",15],["ecmwf","ECMWF",25]];
let tm=0;
$('tchips').innerHTML=MODS.map((m,i)=>`<button class="chip" type="button" data-i="${i}" aria-pressed="${i===0}">${m[1]} ${m[2]} km</button>`).join('');
$('tchips').addEventListener('click',e=>{const b=e.target.closest('button');if(!b)return;tm=+b.dataset.i;for(const c of $('tchips').children)c.setAttribute('aria-pressed',c===b);tdraw()});
function modelGround(dx){const pts=[];for(let c=0;c*dx<60;c++){const a=c*dx,b=Math.min(60,(c+1)*dx);const sel=prof.filter(p=>p[0]>=a&&p[0]<=b);pts.push([(a+b)/2,sel.reduce((s,p)=>s+p[1],0)/sel.length])}return pts}
function interp(pts,x){if(x<=pts[0][0])return pts[0][1];for(let i=1;i<pts.length;i++)if(x<=pts[i][0]){const f=(x-pts[i-1][0])/(pts[i][0]-pts[i-1][0]);return pts[i-1][1]*(1-f)+pts[i][1]*f}return pts[pts.length-1][1]}
function tdraw(){
 const s=$('tsvg'),W=s.clientWidth,Hh=s.clientHeight;if(!W)return;
 const m=MODS[tm],col=cssv('--'+m[0]),pts=modelGround(m[2]);
 const L=W<520?40:54,R=14,T=16,B=34,X=x=>L+x/60*(W-L-R),Y=z=>T+(3500-z)/(3500-500)*(Hh-T-B);
 const area=`M${X(0)},${Y(500)} `+prof.map(p=>`L${X(p[0]).toFixed(1)},${Y(p[1]).toFixed(1)}`).join(' ')+` L${X(60)},${Y(500)}Z`;
 const line=pts.map((p,i)=>`${i?'L':'M'}${X(p[0]).toFixed(1)},${Y(p[1]).toFixed(1)}`).join(' ');
 const mg=interp(pts,station[0]);
 let ticks='';for(let z=1000;z<=3500;z+=500)ticks+=`<line x1="${L}" x2="${W-R}" y1="${Y(z)}" y2="${Y(z)}" stroke="currentColor" opacity=".12"/><text x="${L-6}" y="${Y(z)+4}" text-anchor="end">${W<520?z/1000+'k':z.toLocaleString()}</text>`;
 for(let x=0;x<=60;x+=(W<520?20:10))ticks+=`<text x="${X(x)}" y="${Hh-10}" text-anchor="middle">${x} km</text>`;
 const sx=X(station[0]),sy=Y(station[1]),my=Y(mg);
 s.innerHTML=`${ticks}<path d="${area}" fill="currentColor" opacity=".16"/><path d="${prof.map((p,i)=>`${i?'L':'M'}${X(p[0]).toFixed(1)},${Y(p[1]).toFixed(1)}`).join(' ')}" fill="none" stroke="currentColor" stroke-width="1.2" opacity=".55"/>
 <path d="${line}" fill="none" stroke="${col}" stroke-width="3"/>${pts.map(p=>`<circle cx="${X(p[0])}" cy="${Y(p[1])}" r="3.5" fill="${col}"/>`).join('')}
 <line x1="${sx}" x2="${sx}" y1="${sy}" y2="${my}" stroke="${col}" stroke-dasharray="4 3" stroke-width="1.5"/>
 <rect x="${sx-6}" y="${sy-12}" width="12" height="12" fill="currentColor"/>
 <text x="${sx+12}" y="${sy-2}">station ${Math.round(station[1]).toLocaleString()} m</text>
 <text x="${sx+12}" y="${(sy+my)/2+18}" fill="${col}">model ground ${Math.round(mg).toLocaleString()} m</text>`;
 $('tcap').textContent=`${m[1]} at ${m[2]} km: its ground under the ridge station is ${Math.round(station[1]-mg)} m lower than the real ridge (${Math.round(station[1]).toLocaleString()} m vs ${Math.round(mg).toLocaleString()} m). Grey is the real 60 km cross-section (made-up terrain); dots are the model's box averages, joined between box centres.`;
}
watch($('tfig'),tdraw);

/* ---------- lesson 7: blend ---------- */
const sstep=e=>{const k=clamp((e-1600)/1000,0,1);return k*k*(3-2*k)};
function bdraw(){
 const s=$('bsvg'),W=s.clientWidth,Hh=s.clientHeight;if(!W)return;
 const e=+$('belev').value,L=42,R=14,T=14,B=34,X=z=>L+(z-800)/2800*(W-L-R),Y=w=>T+(1-w)*(Hh-T-B),acc=cssv('--acc');
 let p='';for(let z=800;z<=3600;z+=20)p+=`${z===800?'M':'L'}${X(z).toFixed(1)},${Y(sstep(z)).toFixed(1)}`;
 let t='';for(const w of[0,.5,1])t+=`<line x1="${L}" x2="${W-R}" y1="${Y(w)}" y2="${Y(w)}" stroke="currentColor" opacity=".12"/><text x="${L-6}" y="${Y(w)+4}" text-anchor="end">${w*100}%</text>`;
 for(let z=1000;z<=3500;z+=(W<520?1000:500))t+=`<text x="${X(z)}" y="${Hh-10}" text-anchor="middle">${z.toLocaleString()} m</text>`;
 s.innerHTML=`<rect x="${X(1600)}" y="${T}" width="${X(2600)-X(1600)}" height="${Hh-T-B}" fill="currentColor" opacity=".06"/>${t}<path d="${p}" fill="none" stroke="${acc}" stroke-width="3"/><line x1="${X(e)}" x2="${X(e)}" y1="${T}" y2="${Hh-B}" stroke="currentColor" stroke-dasharray="4 3"/><circle cx="${X(e)}" cy="${Y(sstep(e))}" r="6" fill="${acc}"/><text x="${X(e)+(e>3000?-10:10)}" y="${Y(sstep(e))+(sstep(e)>.8?22:-10)}" text-anchor="${e>3000?'end':'start'}">${Math.round(sstep(e)*100)}% 700 hPa</text>`;
 const w=sstep(e),v=(1-w)*(+$('b10').value||0)+w*(+$('b700').value||0);
 $('belevO').textContent=`${e.toLocaleString()} m`;
 $('bread').textContent=`At ${e.toLocaleString()} m the blend takes ${Math.round(w*100)}% of the 700 hPa wind: ${Math.round(v)} km/h (same direction assumed; the app blends u and v, so opposite directions partly cancel).`;
}
for(const id of['belev','b10','b700'])$(id).addEventListener('input',bdraw);
watch($('bfig'),bdraw);

/* ---------- lesson 15: every model's fit, live from verify/calib.json (snapshot if it doesn't load) ---------- */
{
const SKM=[["hrdps","HRDPS 2.5 km"],["rrfs","RRFS 3 km"],["rdps","RDPS 10 km"],["gdps","GDPS 15 km"],["ecmwf","ECMWF 25 km"]];
const SNAP={"generated":"2026-12-10T19:12:03Z","margin":0.3,"open_kmh":7.0,"windy_kmh":20.0,"models":{"ecmwf":{"global":{"lo":1200.0,"hi":3600.0,"wmax":0.7,"scale":0.961,"n":110923,"stations_open":159,"ready":true,"mae":{"cv_raw":8.76,"cv_cal":7.6},"score":{"hidden_weeks":{"fit":{"all":7.6,"windy":13.1,"kite":0.71},"10m":{"all":8.2,"windy":13.95,"kite":0.681},"blend":{"all":8.76,"windy":14.52,"kite":0.692},"phys":{"all":7.89,"windy":13.1,"kite":0.708}},"opponent":"10m","fallback":"10m"}},"stations":364,"st_ready":261},"gdps":{"global":{"lo":1200.0,"hi":4000.0,"wmax":0.8,"scale":1.109,"n":110923,"stations_open":159,"ready":true,"mae":{"cv_raw":8.74,"cv_cal":7.72},"score":{"hidden_weeks":{"fit":{"all":7.72,"windy":13.76,"kite":0.705},"10m":{"all":8.48,"windy":15.48,"kite":0.67},"blend":{"all":8.74,"windy":15.63,"kite":0.689},"phys":{"all":7.89,"windy":14.0,"kite":0.702}},"opponent":"10m","fallback":"10m"}},"stations":364,"st_ready":249},"hrdps":{"global":{"lo":1400.0,"hi":4200.0,"wmax":1.0,"scale":1.04,"n":110923,"stations_open":159,"ready":true,"mae":{"cv_raw":7.99,"cv_cal":7.01},"score":{"hidden_weeks":{"fit":{"all":7.01,"windy":12.37,"kite":0.74},"10m":{"all":7.45,"windy":13.34,"kite":0.719},"blend":{"all":7.99,"windy":13.92,"kite":0.724},"phys":{"all":7.19,"windy":12.33,"kite":0.735}},"opponent":"10m","fallback":"10m"}},"stations":364,"st_ready":238},"rdps":{"global":{"lo":1000.0,"hi":3800.0,"wmax":0.7,"scale":1.071,"n":110919,"stations_open":159,"ready":true,"mae":{"cv_raw":8.76,"cv_cal":7.54},"score":{"hidden_weeks":{"fit":{"all":7.54,"windy":13.45,"kite":0.712},"10m":{"all":8.3,"windy":15.13,"kite":0.675},"blend":{"all":8.76,"windy":15.52,"kite":0.692},"phys":{"all":7.77,"windy":13.73,"kite":0.707}},"opponent":"10m","fallback":"10m"}},"stations":364,"st_ready":258},"rrfs":{"global":{"lo":2000.0,"hi":2800.0,"wmax":0.4,"scale":0.899,"n":3413,"stations_open":158,"ready":true,"mae":{"cv_raw":11.52,"cv_cal":8.19},"score":{"hidden_weeks":{"fit":{"all":8.19,"windy":10.84,"kite":0.74},"10m":{"all":8.58,"windy":11.17,"kite":0.739},"blend":{"all":11.52,"windy":14.31,"kite":0.69},"phys":{"all":10.11,"windy":12.45,"kite":0.714}},"opponent":"10m","fallback":"10m"}},"stations":362,"st_ready":0}}};
const norm=c=>({generated:c.generated,margin:c.margin??0.3,windy:c.windy_kmh??c.windy,models:Object.fromEntries(Object.entries(c.models||{}).map(([k,m])=>[k,{global:m.global,
 stations:typeof m.stations==='number'?m.stations:Object.keys(m.stations||{}).length,
 st_ready:m.st_ready??Object.values(m.stations||{}).filter(s=>s.ready).length}]))});
let CAL=norm(SNAP),live=false;
const BL={lo:1600,hi:2600,wmax:1,scale:1};
const share=(e,f)=>{const k=clamp((e-f.lo)/Math.max(1,f.hi-f.lo),0,1);return f.wmax*k*k*(3-2*k)};
const pct=x=>`${Math.round(x*100)} %`,num=x=>Math.round(x).toLocaleString();
const rules=()=>[{label:'Fixed blend',f:BL,col:'currentColor',sw:'var(--ink)',dash:true},
 ...SKM.filter(([k])=>CAL.models[k]).map(([k,l])=>{const g=CAL.models[k].global;
  return{label:g.ready?l:`${l} (no fit in use: 10 m)`,f:g.ready?g:{lo:BL.lo,hi:BL.hi,wmax:0,scale:1},col:cssv('--'+k),sw:cssv('--'+k)}})];
function skdraw(){
 const s=$('sksvg'),W=s.clientWidth,Hh=s.clientHeight;if(!W)return;
 const e=+$('skelev').value,turn=+$('skturn').value*Math.PI/180,a10=Math.max(0,+$('sk10').value||0),a7=Math.max(0,+$('sk700').value||0);
 const L=42,R=14,T=14,B=34,X=z=>L+(z-500)/3500*(W-L-R),Y=w=>T+(1-w)*(Hh-T-B),rs=rules();
 let g='';for(const w of[0,.5,1])g+=`<line x1="${L}" x2="${W-R}" y1="${Y(w)}" y2="${Y(w)}" stroke="currentColor" opacity=".12"/><text x="${L-6}" y="${Y(w)+4}" text-anchor="end">${w*100}%</text>`;
 for(let z=1000;z<=4000;z+=(W<520?1000:500))g+=`<text x="${X(z)}" y="${Hh-10}" text-anchor="middle">${z.toLocaleString()} m</text>`;
 let p='';for(const r of rs){let d='';for(let z=500;z<=4000;z+=25)d+=`${z===500?'M':'L'}${X(z).toFixed(1)},${Y(share(z,r.f)).toFixed(1)}`;
  p+=`<path d="${d}" fill="none" stroke="${r.col}" stroke-width="${r.dash?2:3}"${r.dash?' stroke-dasharray="6 4"':''}/>`}
 let dots='';for(const r of rs)dots+=`<circle cx="${X(e)}" cy="${Y(share(e,r.f))}" r="5" fill="${r.col}"/>`;
 s.innerHTML=`${g}${p}<line x1="${X(e)}" x2="${X(e)}" y1="${T}" y2="${Hh-B}" stroke="currentColor" stroke-dasharray="4 3"/>${dots}<text x="${L+6}" y="${T+12}">share of the 700 hPa wind</text>`;
 // 10 m wind toward the north; the 700 hPa wind turned by the chosen angle; mixed as vectors
 const v10=[0,a10],v7=[a7*Math.sin(turn),a7*Math.cos(turn)];
 const wind=(w,sc)=>sc*Math.hypot(v10[0]+w*(v7[0]-v10[0]),v10[1]+w*(v7[1]-v10[1]));
 const sw=c=>`<span class="sw" style="background:${c}"></span>`;
 $('skrows').innerHTML=[[`10 m`,0,1,'transparent'],[`700 hPa`,1,1,'transparent'],...rs.map(r=>[r.label,share(e,r.f),r.f.scale,r.sw])]
  .map(([l,w,sc,c])=>`<tr><td>${c==='transparent'?'':sw(c)}${l}</td><td class="n">${pct(w)}</td><td class="n">×${(+sc).toFixed(2)}</td><td class="n"><b>${Math.round(wind(w,sc))}</b> km/h</td></tr>`).join('');
 $('skelevO').textContent=`${e.toLocaleString()} m`;$('skturnO').textContent=`${$('skturn').value}°`;
}
function skfits(){
 $('skfits').innerHTML=SKM.filter(([k])=>CAL.models[k]).map(([k,l])=>{const m=CAL.models[k],g=m.global,mae=g.mae||{};
  const f=v=>v==null?'–':v.toFixed(1);
  const sc=g.score,hw=sc&&sc.hidden_weeks,opp=sc?sc.opponent:'blend',on=sc?(sc.fallback==='blend'?'the fixed blend':'the plain 10 m wind'):'the plain 10 m wind';
  const a=hw?hw[opp].windy:mae.cv_raw,b=hw?hw.fit.windy:mae.cv_cal,lab=hw?(opp==='10m'?'10 m':'blend'):'blend';
  return `<tr><td><span><span class="sw" style="background:var(--${k})"></span>${l}</span></td><td>${g.ready?`0 → ${pct(g.wmax)} from ${num(g.lo)} to ${num(g.hi)} m`:`not in use: ${on}`}</td><td class="n">×${g.scale.toFixed(2)}</td><td class="n"><span>${lab} ${f(a)} → ${g.ready?'<b>':''}${f(b)}${g.ready?'</b>':''}</span></td><td class="n">${g.stations_open??'–'} / ${(g.n??0).toLocaleString()}</td><td class="n">${m.st_ready} of ${m.stations}</td></tr>`}).join('');
 const when=new Date(CAL.generated).toLocaleString('en-CA',{timeZone:'America/Edmonton',dateStyle:'medium',timeStyle:'short'});
 $('skfitcap').textContent=`Mean absolute error on windy hours (${CAL.windy??20} km/h or more) at the open stations, each scored by a fit that never saw its week, against the better of the plain 10 m wind and the fixed blend (Lesson 14); a fit is used only when it wins there by at least ${CAL.margin} km/h without losing more than that on all hours. ${live?`Live from the current calibration (${when} Mountain time; refitted every 3 hours).`:`Snapshot of ${when} Mountain time: the live calibration didn't load.`}`;
}
for(const id of['skelev','sk10','sk700','skturn'])$(id).addEventListener('input',skdraw);
watch($('skfig'),skdraw);skfits();
fetch('/data/verify/calib.json',{cache:'no-cache'}).then(r=>r.ok?r.json():null).then(c=>{if(c&&c.models){CAL=norm(c);live=true;skfits();skdraw()}}).catch(()=>{});
}

/* ---------- lesson 10: averaging ---------- */
function adraw(){
 const s=$('asvg'),W=s.clientWidth,Hh=s.clientHeight;if(!W)return;
 const A=t=>12+43*Math.exp(-((t-18)**2)/(2*2.6*2.6)),Bm=t=>12+43*Math.exp(-((t-26)**2)/(2*2.6*2.6)),M=t=>(A(t)+Bm(t))/2;
 const L=40,R=W<520?14:80,T=18,B=32,X=t=>L+t/42*(W-L-R),Y=v=>T+(60-v)/60*(Hh-T-B);
 const path=f=>{let p='';for(let t=0;t<=42;t+=0.25)p+=`${t?'L':'M'}${X(t).toFixed(1)},${Y(f(t)).toFixed(1)}`;return p};
 let g='';for(const v of[0,20,40,60])g+=`<line x1="${L}" x2="${W-R}" y1="${Y(v)}" y2="${Y(v)}" stroke="currentColor" opacity=".12"/><text x="${L-6}" y="${Y(v)+4}" text-anchor="end">${v}</text>`;
 for(let t=0;t<=42;t+=(W<520?12:6))g+=`<text x="${X(t)}" y="${Hh-8}" text-anchor="middle">${t} h</text>`;
 const ca=cssv('--hrdps'),cb=cssv('--gdps');
 s.innerHTML=`${g}<path d="${path(A)}" fill="none" stroke="${ca}" stroke-width="3"/><path d="${path(Bm)}" fill="none" stroke="${cb}" stroke-width="3"/><path d="${path(M)}" fill="none" stroke="currentColor" stroke-width="2.5" stroke-dasharray="7 5"/>
 <text x="${X(18)}" y="${Y(55)-8}" text-anchor="middle" fill="${ca}">model A</text><text x="${X(26)}" y="${Y(55)-8}" text-anchor="middle" fill="${cb}">model B</text><text x="${X(22)}" y="${Y(M(22))+22}" text-anchor="middle">average</text><text x="${L+4}" y="${T+4}">km/h</text>`;
}
watch($('afig'),adraw);

/* ---------- lesson 11: verification bars (skill.json, 2026-12-07 23:38Z) ---------- */
const SK=[["HRDPS","hrdps",{"10 m":[6.9,-1.6,267],"WindNinja":[6.0,-0.7,267],"Blend":[12.0,9.1,267],"700 hPa":[30.6,30.6,267]}],
 ["RDPS","rdps",{"10 m":[6.3,-5.1,1083],"WindNinja":[6.0,-4.8,1083],"Blend":[12.5,8.7,1083],"700 hPa":[37.4,37.3,1083]}],
 ["ECMWF","ecmwf",{"10 m":[6.0,-3.6,543],"WindNinja":[5.6,-2.8,543],"Blend":[13.0,9.9,543],"700 hPa":[36.2,36.1,543]}]];
$('vbars').innerHTML=SK.map(([n,k,d])=>`<div class="bgrp"><span class="sw" style="background:var(--${k})"></span>${n} <span class="small">(${Object.values(d)[0][2]} pairs)</span></div><div class="bars">`+Object.entries(d).map(([lv,[mae,bias]])=>`<div class="bar"><span>${lv}</span><span><i style="width:${mae/40*100}%;background:var(--${k});opacity:${lv==='700 hPa'?.45:1}"></i></span><span>${mae.toFixed(1)}</span></div>`).join('')+`</div><p class="small" style="margin:2px 0 0">Bias: ${Object.entries(d).map(([lv,[,b]])=>`${lv} ${b>0?'+':''}${b}`).join(', ')} km/h</p>`).join('');

/* ---------- lesson 12: WindNinja tables ---------- */
const WN={"Nakiska Ridgetop":[2435,[1.948,8],[2.069,-.5],[2.001,-9],[1.762,-14.5],[1.454,-14],[1.272,-3.5],[1.387,9],[1.682,11.5]],
 "Tangle Ridge":[2986,[2.336,8],[2.371,-2.5],[2.153,-12],[1.75,-16.5],[1.364,-11],[1.296,7.5],[1.624,18],[2.055,16.5]],
 "Vulture Peak":[2906,[1.883,-2],[1.761,-11.5],[1.481,-17],[1.162,-13.5],[1.036,2],[1.233,14.5],[1.54,15],[1.802,8.5]],
 "Asulkan":[2268,[1.255,6],[1.228,-1.5],[1.097,-8],[.918,-7.5],[.806,1],[.857,13.5],[1.019,17],[1.175,13.5]],
 "Rogers Pass":[1334,[1.006,-10],[.9,-28.5],[.665,-44],[.348,-49.5],[.202,15],[.496,37.5],[.785,25],[.966,7.5]]};
const wtab=n=>{const t={},r=WN[n].slice(1);for(let i=0;i<16;i++)t[i*22.5]=r[i%8];return t};
let wsite="Nakiska Ridgetop";
$('wchips').innerHTML=Object.keys(WN).map(n=>`<button class="chip" type="button" data-n="${n}" aria-pressed="${n===wsite}">${n}</button>`).join('');
$('wchips').addEventListener('click',e=>{const b=e.target.closest('button');if(!b)return;wsite=b.dataset.n;for(const c of $('wchips').children)c.setAttribute('aria-pressed',c===b);wdraw()});
function wlook(t,from){const ds=Object.keys(t).map(Number).sort((a,b)=>a-b),f=((from%360)+360)%360;for(let i=0;i<ds.length;i++){const d=ds[i],d2=ds[(i+1)%ds.length],span=((d2-d+360)%360)||360,o=(f-d+360)%360;if(o<=span){const w=o/span;return[t[d][0]*(1-w)+t[d2][0]*w,t[d][1]*(1-w)+t[d2][1]*w]}}return[1,0]}
function wdraw(){
 const s=$('wsvg'),W=s.clientWidth,Hh=s.clientHeight;if(!W)return;
 const t=wtab(wsite),cx=W/2,cy=Hh/2,Rr=Math.min(W,Hh)/2-30,rs=r=>r/2.5*Rr,acc=cssv('--acc'),dir=+$('wdir').value;
 const P=(d,r)=>[cx+rs(r)*Math.sin(d*Math.PI/180),cy-rs(r)*Math.cos(d*Math.PI/180)];
 let g='';for(const r of[.5,1,1.5,2,2.5])g+=`<circle cx="${cx}" cy="${cy}" r="${rs(r)}" fill="none" stroke="currentColor" opacity="${r===1?.55:.13}" ${r===1?'stroke-dasharray="4 3"':''}/>`;
 for(const[d,l]of[[0,'N'],[90,'E'],[180,'S'],[270,'W']]){const[x,y]=P(d,2.72);g+=`<text x="${x}" y="${y+4}" text-anchor="middle" font-weight="700">${l}</text>`}
 const[lx,ly]=P(35,1);g+=`<text x="${lx+4}" y="${ly-4}">1.0×</text>`;
 let pts='';for(let d=0;d<=360;d+=5){const[x,y]=P(d,wlook(t,d)[0]);pts+=`${d?'L':'M'}${x.toFixed(1)},${y.toFixed(1)}`}
 const[r0]=wlook(t,dir),[px,py]=P(dir,r0);
 s.innerHTML=`${g}<path d="${pts}Z" fill="${acc}" fill-opacity=".18" stroke="${acc}" stroke-width="2.5"/><line x1="${cx}" y1="${cy}" x2="${px}" y2="${py}" stroke="currentColor" stroke-width="1.5"/><circle cx="${px}" cy="${py}" r="6" fill="currentColor"/>`;
 const sp=+$('wspd').value||0,[ratio,turn]=wlook(t,dir);
 $('wdirO').textContent=`${dir}° ${compass(dir)}`;
 $('wres').textContent=`${Math.round(sp*ratio)} km/h from ${compass(dir+turn)}`;
 $('wread').textContent=`${wsite} (DEM ${WN[wsite][0].toLocaleString()} m): ×${ratio.toFixed(2)} speed, turned ${turn>=0?'+':''}${turn.toFixed(1)}°. A wind from ${compass(dir+180)} would get the same ×${wlook(t,dir+180)[0].toFixed(2)}.`;
}
for(const id of['wdir','wspd'])$(id).addEventListener('input',wdraw);
watch($('wfig'),wdraw);
const SP=[["Nakiska Ridgetop",28.6,17.6,11.1,11.3,12.0],["MacDonald W Shoulder",17.5,12.6,11.3,10.2,18.2],["Bosworth Upper",23.4,17.6,12.9,11.8,11.8],["Vulture Peak",18.0,7.6,6.2,16.5,16.5],["Asulkan",9.2,5.7,5.8,8.2,20.9],["Rogers Pass (valley)",6.2,3.2,3.8,3.2,28.1],["Tangle Ridge",18.8,17.0,15.3,17.4,17.4],["Lookout",12.6,9.2,8.4,22.2,22.2]];
$('spike').innerHTML=SP.map(r=>{const m=Math.min(...r.slice(2));return`<tr><td>${r[0]}</td><td class="n">${r[1].toFixed(1)}</td>${r.slice(2).map(v=>`<td class="n">${v===m?`<b class="best">${v.toFixed(1)}</b>`:v.toFixed(1)}</td>`).join('')}</tr>`}).join('');

/* ---------- lesson 13: katabatic estimate ---------- */
function kcalc(){
 const dt=+$('kdt').value,h=+$('kh').value,a=+$('ka').value,c=+$('kc').value,sy=+$('ks').value,k=+$('kk').value;
 const dte=dt*(1-0.8*c/100),damp=clamp(1-sy/40,0,1),u=k*Math.sqrt(9.81*(dte/270)*h*Math.sin(a*Math.PI/180))*damp*3.6;
 $('kdtO').textContent=`${dt} K`;$('khO').textContent=`${h} m`;$('kaO').textContent=`${a}°`;$('kcO').textContent=`${c}%`;$('ksO').textContent=`${sy} km/h`;$('kkO').textContent=k.toFixed(1);
 $('kres').textContent=`${u.toFixed(0)} km/h downslope`;
 $('kread').textContent=`Effective cooling ${dte.toFixed(1)} K after cloud; ${Math.round(damp*100)}% survives the synoptic mixing. ${u>=15?'Strong enough to fight a forecast upslope breeze.':u>=6?'Noticeable: a light downslope drift on the snow.':'Weak: mixed away or barely there.'}`;
}
for(const id of['kdt','kh','ka','kc','ks','kk'])$(id).addEventListener('input',kcalc);
kcalc();

/* ---------- lesson 14: gap-flow estimate ---------- */
const SMAX=(Math.log(10/0.0005)/Math.log(100/0.0005))*(Math.log(100/0.5)/Math.log(10/0.5));
function gcalc(){
 const dp=+$('gdp').value,k=+$('gk').value,fe=+$('gf').value;
 const lim=Math.sqrt(2*dp*100/1.05)*3.6,sm=1+(SMAX-1)*Math.min(1,fe/3000),est=k*lim*sm;
 $('gdpO').textContent=`${dp.toFixed(1)} hPa`;$('gkO').textContent=k.toFixed(2);$('gfO').textContent=`${(fe/1000).toFixed(1)} km`;
 $('gres').textContent=`${Math.round(est)} km/h along the valley`;
 $('gread').textContent=`Bernoulli limit ${Math.round(lim)} km/h × k ${k.toFixed(2)} = ${Math.round(k*lim)} km/h, × ${sm.toFixed(2)} for the smooth fetch.`;
}
for(const id of['gdp','gk','gf'])$(id).addEventListener('input',gcalc);
gcalc();

/* ---------- lesson 15: snow transport rate ---------- */
function sdraw(){
 const s=$('ssvg'),W=s.clientWidth,Hh=s.clientHeight;if(!W)return;
 const ns=+$('snew').value,av=0.15+0.85*Math.min(1,ns/15),f=U=>((Math.max(0,U-15)/35)**3)*av;
 const L=36,R=14,T=14,B=32,X=U=>L+U/90*(W-L-R),Y=v=>T+(1-Math.min(v,8)/8)*(Hh-T-B),acc=cssv('--acc');
 let p='';for(let U=0;U<=90;U+=1)p+=`${U?'L':'M'}${X(U).toFixed(1)},${Y(f(U)).toFixed(1)}`;
 let g='';for(const v of[0,2,4,6,8])g+=`<line x1="${L}" x2="${W-R}" y1="${Y(v)}" y2="${Y(v)}" stroke="currentColor" opacity=".12"/><text x="${L-6}" y="${Y(v)+4}" text-anchor="end">${v}</text>`;
 for(let U=0;U<=90;U+=(W<520?30:15))g+=`<text x="${X(U)}" y="${Hh-8}" text-anchor="middle">${U}${U===0?'':' km/h'}</text>`;
 s.innerHTML=`<rect x="${X(75)}" y="${T}" width="${X(90)-X(75)}" height="${Hh-T-B}" fill="currentColor" opacity=".07"/>${g}<path d="${p}" fill="none" stroke="${acc}" stroke-width="3"/><circle cx="${X(50)}" cy="${Y(f(50))}" r="5" fill="${acc}"/><text x="${X(50)-8}" y="${Y(f(50))-10}" text-anchor="end">${f(50).toFixed(2)} units/h at 50</text><text x="${X(82.5)}" y="${T+16}" text-anchor="middle">far</text><text x="${L+4}" y="${T+14}">rate</text>`;
 $('snewO').textContent=`${ns} cm (available ${av.toFixed(2)})`;
}
$('snew').addEventListener('input',sdraw);
watch($('sfig'),sdraw);

/* ---------- glossary ---------- */
const GL=[["u, v","Wind toward the east and toward the north, m/s."],["Wind direction","Where the wind comes from, in degrees clockwise from north."],["Run / cycle","One model forecast, named by its start time in UTC (00Z, 12Z)."],["Lead","Hours from the run's start to the valid time."],["Δx","Grid spacing. Effective resolution is about 5–7 Δx."],["700 hPa","A pressure surface around 3,000 m, usually above the boundary layer."],["Boundary layer","The lowest 0.5–2 km, where the ground's friction and heating mix the air."],["GRIB2","The binary format weather models publish in."],["Grid-relative","u and v measured along a model's own grid axes, not true east/north."],["Bias","Average of forecast minus observed."],["MAE","Mean absolute error: the typical size of a miss."],["Mass-consistent","A wind field adjusted to conserve air (no divergence), as in WindNinja."],["Katabatic","Wind driven downhill by cold, dense air at the surface."],["Anabatic","Upslope wind driven by sun-warmed slopes."],["Inversion","Temperature rising with height; traps cold air in valleys."],["Gust factor","Gust divided by mean wind."],["Blend share (w)","How much of the 700 hPa wind is mixed into the 10 m wind, 0 to 1, mixed as vectors (Lessons 7 and 15)."],["Open station","A station the global fit is fitted on: since 0.31, at least 2 % of its QC-clean hours reach 20 km/h, over at least 72 hours (before: an observed mean of 7 km/h)."],["Windy hours","Hours with 20 km/h or more observed or forecast; the score that decides whether a fit is used (0.31)."],["Hidden stations","A score where each quarter of the stations is predicted by a fit made without them: how good the map is where there is no station."],["Station QC","Hours left out because the sensor looks dead or stuck (0.31)."],["Hidden weeks","Cross-validation by whole weeks: each block of weeks is scored by a fit made without it, and a fit is used only if it wins there by 0.3 km/h (Lesson 14)."],["MOS","Model output statistics: corrections fitted on past forecasts and observations."],["Ensemble","Many runs from perturbed starts; their spread measures uncertainty."]];
$('gloss').innerHTML=GL.map(([t,d])=>`<dt style="font-weight:700;margin-top:8px">${t}</dt><dd style="margin:0">${d}</dd>`).join('');
}
