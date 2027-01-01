// Read-only. Run from the companion root with Node 24.
// Default: report. --walk, --eyes and --extra enforce a group; --all enforces all groups.
// A passing metadata check cannot establish visual quality, anatomical contact or app playback.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
const flags = process.argv.slice(2);
if (flags.some(f=>!['--walk','--eyes','--extra','--all'].includes(f))) throw Error('Use --walk, --eyes, --extra or --all');
const load = name => import(pathToFileURL(resolve(name)).href);
const {validateManifest,geometryAt}=await load('web/atelier/packages.js');
const {walkingSeries,planWalk,sampleWalk,usesNativeSupportLine}=await load('desktop/src/walk-plan.ts');
const json = name => JSON.parse(readFileSync(name,'utf8'));
const root = 'web/atelier/packs/';
const inventory = json(root+'catalogs.json').assets;
const catalog = json(root+'storm/catalog.json').looks;
const problems = {base:[],walk:[],eyes:[],extra:[]};
const missing = (group,note)=>problems[group].push(note);
const out = {metric:'logical pixels, scale 0.5',walk:[],looks:[],problems};
const point=(p)=>Array.isArray(p)&&p.length===2&&p.every(Number.isFinite);
const sideList=['left','right'];
const planted=(s,side)=>s.support==='both'||s.support===side;
const distance=(a,b)=>Math.hypot(a[0]-b[0],a[1]-b[1]);
const round=x=>Math.round(x*1000)/1000;

function walk(look,view) {
  const tracks=walkingSeries(view);
  if (!same(tracks.map(s=>s.direction).sort(),sideList)) missing('walk',look+': need left and right');
  for(const series of tracks){
    const id=look+'/'+series.direction;
    if(!usesNativeSupportLine(series))missing('walk',id+': base.y changes on the native horizontal route');
    if([series.in,series.hold,series.out].some(c=>c.motionSampling!=='frame'))missing('walk',id+': frame-sampled motion required');
    const route=planWalk({series:[series],scale:0.5,start:[960,810],area:{x:0,y:0,width:1920,height:1080},
      sceneEpoch:1,startedAt:0,routeId:'audit',cycles:2});
    if(!route||route.cycles!==2){missing('walk',id+': invalid route');continue}
    const at=t=>sampleWalk(route,t);
    const times=new Set([0,route.durationMs]);
    const discontinuities=[];
    for(const part of route.parts){
      const c=part.clip, start=part.startsMs;
      let t=start;
      for(const frame of c.source.frames){times.add(t);t+=frame.at(-1)}
      for(const key of c.geometry??[])times.add(start+key.atMs);
      for(const key of c.motion??[])times.add(start+key[0]);
      if(start>0){
        const prev=at(start-.001),next=at(start);
        const common=sideList.filter(side=>planted(prev,side)&&planted(next,side));
        if(!common.length)missing('walk',id+': no shared support at '+start+'ms');
        for(const side of common)discontinuities.push(distance(prev.feet[side],next.feet[side]));
      }
    }
    const keys=[...new Set([...times].flatMap(t=>[t-.001,t,t+.001]))]
      .filter(t=>t>=0&&t<=route.durationMs).sort((a,b)=>a-b);
    const maximum={in:0,hold:0,out:0};
    const details={};
    const steps={in:0,hold:0,out:0};
    let across=0;
    function inspect(timestamps,pass){
      const refs=new Map(),local=new Map();
      let previousPhase;
      for(const t of timestamps){
        const s=at(t);
        if(previousPhase!==s.phase)local.clear();
        previousPhase=s.phase;
        for(const side of sideList){
          if(!planted(s,side)){refs.delete(side);local.delete(side);continue}
          const p=s.feet[side];
          if(!point(p))throw Error(id+' missing foot '+side);
          if(!refs.has(side))refs.set(side,p);
          across=Math.max(across,distance(refs.get(side),p));
          if(!local.has(side)){local.set(side,p);continue}
          steps[s.phase]++;
          const delta=distance(local.get(side),p);
          if(delta>maximum[s.phase]){
            maximum[s.phase]=delta;
            details[s.phase]={pass,side,routeMs:round(t),file:s.frame?.path};
          }
        }
      }
    }
    inspect(keys,'keys');
    for(const hz of [30,60,144])for(const shift of [0,.5])for(const skip of [false,true]){
      const points=[];
      for(let i=0;i*1000/hz+shift<route.durationMs;i++){
        if(!skip||i%11!==7)points.push(i*1000/hz+shift);
      }
      points.push(route.durationMs);
      inspect(points,hz+'Hz+'+shift+(skip?'/drop11':''));
    }
    const seam=Math.max(0,...discontinuities);
    if(Object.values(steps).some(x=>x===0))missing('walk',id+': not enough samples of support');
    if([across,seam,...Object.values(maximum)].some(x=>x>2+1e-6))missing('walk',id+': drift > 2');
    out.walk.push({id,inPx:round(maximum.in),holdPx:round(maximum.hold),outPx:round(maximum.out),
      continuousPx:round(across),seamPx:round(seam),worstFrameInPhase:details});
  }
}

for(const look of ['storm','yoruichi','yoruichi_cat']){
  const owner=catalog.find(c=>c.lookId===look&&c.characterId==='yoruichi');
  if(!owner)throw Error('Missing catalog entry '+look);
  const prefix='storm/looks/'+look+'/';
  const raw=json(root+prefix+'manifest.json');
  const data=validateManifest(raw,owner,p=>inventory[prefix+p],msg=>missing('base',look+': '+msg));
  const full=data.views.full;
  if(!full)throw Error('No full view '+look);
  walk(look,full);
  const hashCache=new Map();
  function hash(path){
    if(!hashCache.has(path))hashCache.set(path,createHash('sha256').update(readFileSync(root+prefix+path)).digest('hex'));
    return hashCache.get(path);
  }
  const lookup=(v,a,k,p)=>v.clips.find(c=>c.action===a&&c.variant===k&&c.phase===p);
  const edge=lookup(full,'edge',look==='yoruichi_cat'?'paws':'swing','hold');
  const carry=lookup(full,'carry',look==='yoruichi_cat'?'air':'a','hold');
  if(!edge||!carry)throw Error('Missing hold in '+look);
  const expectedSeat=look==='yoruichi_cat'?[256,548]:[256,666];
  const base=(v,c)=>({pose:c?.from??'neutral',file:c?.source.frames[0][0]??v.still,
    geom:geometryAt(v,c,0)});
  const e=base(full,edge),g=base(full,carry);
  if(!same(e.geom.anchors.seat,expectedSeat)||!same(e.geom.anchors.base,expectedSeat))missing('base',look+': seat/base changed');
  const entry={look,pose:e.pose,seat:e.geom.anchors.seat,original:e.file,eyes:0,extra:0};
  out.looks.push(entry);
  const fingerprints=new Set();
  function take(group,v,viewName,action,variant,phase,first,last){
    const c=lookup(v,action,variant,phase);
    const name=[look,viewName,action,variant,phase].join('/');
    const fail=msg=>missing(group,name+': '+msg);
    if(!c){fail('missing');return}
    if(c.from!==first.pose||c.to!==last.pose)fail('wrong pose');
    if(c.source.type!=='frames'){fail('expected PNG sequence');return}
    const f=c.source.frames;
    if(f[0][0]!==first.file||f.at(-1)[0]!==last.file)fail('wrong join image');
    if(new Set(f.map(([file])=>hash(file))).size<2)fail('no distinct PNGs');
    let t=0;
    for(const [j,[file,duration]] of f.entries()){
      const key=c.geometry?.find(x=>x.atMs===t);
      const required=['base','face','grip','speech','fx'];
      if(group==='eyes'||action==='transfer')required.push('seat');
      if(!key?.zones?.length||required.some(k=>!point(key?.anchors?.[k])))fail('incomplete geometry at '+t);
      const geo=geometryAt(v,c,t);
      if(group==='eyes'&&(!same(geo.anchors.seat,expectedSeat)||!same(geo.anchors.base,expectedSeat)))fail('seat drift '+file);
      const ref=j===0?first:j===f.length-1?last:null;
      if(ref&&(!same(geo.anchors,ref.geom.anchors)||!same(geo.zones,ref.geom.zones)))fail('join geometry at '+t);
      t+=duration;
    }
    if(!c.safeMs?.includes(0)||!c.safeMs.includes(t-f.at(-1)[1]))fail('missing safe entry/exit');
    if(group==='eyes'){
      if(c.direction!==variant||c.mirrorAllowed!==false||c.motion)fail('direction / mirrorAllowed / motion');
      const sig=f.map(([file])=>hash(file)).join('/');
      if(fingerprints.has(sig))fail('same PNG sequence as another direction');
      fingerprints.add(sig);
      entry.eyes++;
    }else entry.extra++;
  }
  for(const d of ['left','right','up','down'])take('eyes',full,'full','look',d,'micro',e,e);
  take('extra',full,'full','transfer','carry_to_edge','once',g,e);
  take('extra',full,'full','transfer','edge_to_carry','once',e,g);
  for(const viewName of ['head','torso','full']){
    const v=data.views[viewName],n=base(v,null);
    for(const d of ['left','right','up','down']){
      const c=lookup(v,'look',d,'once');
      if(!c||c.from!=='neutral'||c.to!=='neutral')missing('base',[look,viewName,d,'neutral look lost'].join('/'));
    }
    take('extra',v,viewName,'touch','stroke','once',n,n);
    if(look==='yoruichi_cat'){
      take('extra',v,viewName,'touch','ear','once',n,n);
      if(viewName==='full')take('extra',v,viewName,'touch','tail','once',n,n);
    }
  }
}
const required=Object.keys(problems).filter(k=>k==='base'||flags.includes('--all')||flags.includes('--'+k));
out.enforced=required;
out.passedByGroup=Object.fromEntries(Object.entries(problems).map(([k,a])=>[k,a.length===0]));
out.selectedPassed=required.every(k=>out.passedByGroup[k]);
out.allPassed=Object.values(out.passedByGroup).every(Boolean);
console.log(JSON.stringify(out,null,2));
if(!out.selectedPassed)process.exitCode=1;
