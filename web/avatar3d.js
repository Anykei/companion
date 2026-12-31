/*
 * Companion Lab — original procedural character rigs.
 * Facing +Z. One unit is approximately half a head. The face is painted
 * dynamically on a sculpted UV mesh; hair locks are tapered, swept solids.
 */
import * as T from './vendor/three.module.js';

const PI=Math.PI, TAU=2*PI;
const color=(hex, mult=1)=>new T.Color(hex).multiplyScalar(mult);
const lighten=(hex, amount)=>new T.Color(hex).lerp(new T.Color('#fff1dd'),amount);
const clamp=(a,b,c)=>Math.max(b,Math.min(a,c));
const vec=p=>new T.Vector3(...p);
function group(parent,x=0,y=0,z=0) {
  const part=new T.Group();
  parent.add(part); part.position.set(x,y,z);
  return part;
}
function mesh(parent,geom,paint,x=0,y=0,z=0) {
  const mat=paint?.isMaterial ? paint : new T.MeshStandardMaterial({color:paint,roughness:.7});
  const m=new T.Mesh(geom,mat);
  m.position.set(x,y,z);parent.add(m);
  return m;
}
function ball(parent,paint,x,y,z,w,h=w,d=w) {
  const b=mesh(parent,new T.SphereGeometry(1,24,16),paint,x,y,z);
  b.scale.set(w,h,d); return b;
}
function line(parent,paint,ps,thickness=.015,closed=false) {
  const path=new T.CatmullRomCurve3(ps.map(vec),closed);
  return mesh(parent,new T.TubeGeometry(path,Math.max(14,ps.length*4),thickness,7,closed),paint);
}
function surface(n,m,sample,paint,parent) {
  const positions=[],indices=[],uv=[];
  for(let j=0;j<=m;j++) for(let i=0;i<=n;i++) {
    const u=i/n,v=j/m;
    const [x,y,z,tu=u,tv=v]=sample(u,v);
    positions.push(x,y,z);uv.push(tu,tv);
    if(i<n && j<m) {
      const k=j*(n+1)+i;
      indices.push(k,k+1,k+n+1,k+1,k+n+2,k+n+1);
    }
  }
  const geo=new T.BufferGeometry();
  geo.setAttribute('position',new T.Float32BufferAttribute(positions,3));
  geo.setAttribute('uv',new T.Float32BufferAttribute(uv,2));
  geo.setIndex(indices);geo.computeVertexNormals();
  // Smooth the seam of a surface of revolution.
  const norm=geo.getAttribute('normal');
  for(let j=0;j<=m;j++) {
    const k=j*(n+1);
    if(Math.abs(positions[3*k]-positions[3*(k+n)])<.00001) {
      const a=new T.Vector3().fromBufferAttribute(norm,k).add(new T.Vector3().fromBufferAttribute(norm,k+n)).normalize();
      norm.setXYZ(k,a.x,a.y,a.z);norm.setXYZ(k+n,a.x,a.y,a.z);
    }
  }
  const obj=mesh(parent,geo,paint);
  obj.material.side=T.DoubleSide;
  return obj;
}
// Rows are [width, height, depth] from bottom to top.
function lathe(parent,paint,rows,offset=0,sculpt=false) {
  const curve=new T.CatmullRomCurve3(rows.map(vec),false,'catmullrom',.42);
  return surface(sculpt?112:48,sculpt?64:rows.length*3,(u,v)=>{
    const {x:rx,y,z:rz}=curve.getPoint(v), angle=TAU*(u-.5);
    const x=rx*Math.sin(angle);
    let z=offset+rz*Math.cos(angle);
    if(sculpt && Math.cos(angle)>0) {
      const nose=.078*Math.exp(-x*x/.008-(y+.323)**2/.011)
          +.032*Math.exp(-x*x/.012-(y+.20)**2/.042);
      const cheek=Math.exp(-((Math.abs(x)-.46)**2)/.085-(y+.33)**2/.045);
      z+=nose+.038*cheek;
      return [x,y,z,x*.5+.5,y*.5+.5];
    }
    return [x,y,z,0,.5];
  },paint,parent);
}
function dispose(obj) {
  const materials=new Set();
  obj.traverse(child=>{
    child.geometry?.dispose();if(child.material)materials.add(child.material);
  });
  for(const mat of materials) {mat.map?.dispose();mat.dispose();}
  obj.removeFromParent();
}
function facePainter(eyes,id) {
  const canvas=document.createElement('canvas');
  canvas.width=canvas.height=896;
  const c=canvas.getContext('2d',{alpha:false});
  const texture=new T.CanvasTexture(canvas);
  texture.colorSpace=T.SRGBColorSpace;
  texture.minFilter=T.LinearFilter;texture.generateMipmaps=false;
  const liner='#3a2430', ink='#2b1928';
  const fill=(path,col)=>{c.fillStyle=col;c.fill(new Path2D(path));};
  function stroke(path,col,w) {
    c.strokeStyle=col;c.lineWidth=w;c.lineCap='round';c.lineJoin='round';c.stroke(new Path2D(path));
  }
  function dot(x,y,w,h,col) {
    c.fillStyle=col;c.beginPath();c.ellipse(x,y,w,h,0,0,TAU);c.fill();
  }
  function glow(x,y,w,h,col) {
    const grad=c.createRadialGradient(x,y,0,x,y,w);grad.addColorStop(0,col);grad.addColorStop(1,col.slice(0,7)+'00');
    c.save();c.translate(x,y);c.scale(1,h/w);c.translate(-x,-y);
    dot(x,y,w,w,grad);c.restore();
  }
  let prev='';
  function draw(blink,gazeX,gazeY,smile,open,brow,flush) {
    const key=[blink,gazeX,gazeY,smile,open,brow,flush].map(v=>Math.round(v*45)).join('/');
    if(prev===key)return;
    prev=key;
    c.setTransform(.896,0,0,.896,448,448);
    c.fillStyle='#ffdfc8';c.fillRect(-500,-500,1000,1000);
    const shade=c.createLinearGradient(0,-470,0,100);
    shade.addColorStop(0,'#a54839cb');shade.addColorStop(.7,'#c85b3624');shade.addColorStop(1,'#da482400');
    c.fillStyle=shade;c.fillRect(-500,-500,1000,1000);
    glow(0,172,46,22,'#ee8667ac');dot(-7,151,7,6,'#fff5dc');
    for(const s of [-1,1]) {
      c.save();c.scale(s,1);
      const pink=Math.round(91+flush*151).toString(16);
      glow(274,174,138,76,'#ff746f'+pink);
      glow(270,173,96,39,'#ff928d7c');
      for(let j=0;j<4;j++)stroke('M'+(236+j*21)+' 164l-6 14','#dc706e96',2.7);
      c.translate(180,65);
      // Brows remain independent of blinking.
      c.save();c.translate(0,-brow*13);
      fill('M-105 -136Q-68 -165 -13 -164Q65 -161 100 -143Q38 -151 -15 -151Q-57 -151 -94 -128Q-106 -125 -105 -136','#5d3c3a');
      c.restore();
      c.translate(0,blink*14);
      if(blink<.97) {
        c.save();c.scale(1,Math.max(.02,1-blink));
        glow(0,-61,155,64,'#ac584955');
        const shape='M-127 26 Q-104 -82 -12 -85 Q75 -92 123 -53 Q128 39 61 74 Q-79 107 -127 26';
        const white=c.createLinearGradient(0,-79,0,86);
        white.addColorStop(0,'#c3aaba');white.addColorStop(.46,'#fffaf5');
        fill(shape,white);
        c.save();c.clip(new Path2D(shape));
        c.translate(-10+gazeX*s*33,gazeY*25-7);
        dot(0,-4,88,103,ink);
        const iris=c.createLinearGradient(0,-86,0,98);
        iris.addColorStop(0,'#1b1225');iris.addColorStop(.44,'#'+color(eyes,.38).getHexString());
        iris.addColorStop(.82,eyes);iris.addColorStop(1,'#'+lighten(eyes,.42).getHexString());
        dot(0,-4,80,95,iris);
        dot(0,-9,40,59,'#251626');
        stroke('M-54 42Q-35 77 17 70Q44 66 55 38','#ffe4ac99',7);
        c.scale(s,1);
        dot(-34,-37,22+flush*4,20+flush*4,'#fffef7');dot(-6,-60,7,7,'white');
        dot(38,40,11,11,'#fff4cf');dot(-30,56,4,5,'#fffbe6');
        c.restore();
        stroke('M56 77Q118 55 122 -18',liner,5.5);
        fill('M-132 31Q-120 -88 -12 -95Q48 -99 95 -83Q132 -68 159 -89Q151 -68 123 -51Q129 -29 113 12Q112 -74 11 -74 Q-96 -83 -132 31',ink);
        fill('M90 -76Q120 -77 131 -108Q136 -85 113 -69M116 -61Q135 -53 153 -65Q151 -49 119 -42',ink);
        stroke('M-91 -84Q-50 -119 16 -113','#95523f8e',4);
        c.restore();
      }
      if(blink>.68) {
        c.save();c.globalAlpha=Math.min(1,(blink-.68)*3.2);
        stroke('M-122 5Q-10 -52 119 6Q125 9 143 -5',liner,14);c.restore();
      }
      if(id==='mira'&&s===1)dot(111,95,5,5,'#633c38');
      c.restore();
    }
    // A small opening and upper teeth read well even at overlay sizes.
    const width=63+smile*29, edge=269-smile*25;
    const lip='M-'+width+' '+edge+'Q0 '+(283+9*smile)+' '+width+' '+edge;
    glow(0,275,102,38,'#ee766780');
    if(open>.02) {
      const mouth=lip+' Q0 '+(292+open*130)+' -'+width+' '+edge;
      fill(mouth,'#6f303c');
      c.save();c.clip(new Path2D(mouth));dot(0,285+open*53,61,open*36,'#f57e7b');
      if(open>.45)dot(0,edge-10,width,35,'#fffdf1');c.restore();
    }
    stroke(lip,'#713635',7);dot(-8,290+open*58,14,3,'#fff5e0bb');
    texture.needsUpdate=true;
  }
  return {texture,draw};
}

// Swept elliptical locks use a guide axis for a smooth taper and ridge.
function lock(parent,paint,knots,axis=[0,0,1],depth=.45) {
  const path=new T.CatmullRomCurve3(knots.map(vec));
  const radii=new T.CatmullRomCurve3(knots.map((p,i)=>new T.Vector3(p[3],i,0)),false,'catmullrom',.37);
  let frame;
  return surface(18,(knots.length-1)*9,(u,v)=>{
    if(!u) {
      const tan=path.getTangent(v);
      const wide=tan.clone().cross(vec(axis)).normalize();
      frame=[path.getPoint(v),wide,wide.clone().cross(tan).normalize(),Math.max(.001,radii.getPoint(v).x)];
    }
    const [p,w,h,r]=frame;
    const k=p.clone().addScaledVector(w,r*Math.cos(TAU*u)).addScaledVector(h,depth*r*Math.sin(TAU*u));
    return k.toArray();
  },paint,parent);
}
function hairRig(head,s) {
  const n=s.id==='nika', r=s.id==='rin',m=s.id==='mira';
  const hair=s.hair;
  const base=color(hair,.8),light=color(hair,1.22),shadow=color(hair,.50);
  const gold='#e6ac51';
  const start=head.children.length;
  // Crown, back volume and hairline.
  ball(head,base,0,.15,-.23,1.05,1.022,.995);
  ball(head,shadow,0,n?-.10:-.21,-.37,1.027,n?1:1.04,.76);
  surface(64,20,(u,v)=>{
    const a=TAU*u,t=(1-v)*(1.04+1.17*(1-Math.max(0,Math.cos(a))**2.5))+.005;
    return [1.052*Math.sin(t)*Math.sin(a),.13+1.053*Math.cos(t),-.088+1.007*Math.sin(t)*Math.cos(a)];
  },hair,head);
  for(const side of [-1,1]) {
    const path=(p,c=hair,d=.48,axis=[0,0,1])=>lock(head,c,p.map(([x,y,z,a])=>[side*x,y,z,a]),axis,d);
    for(let i=0;i<5;i++){
      const a=i/4, x=.925-.208*a, z=.18-.85*a;
      path([[.22,1.01,-.1,.08],[.80,.69,z*.63,.27],[x+.02,-.1,z,.266],
        [x+(m?.11:.0),-.63,z-.04,.255],[x-.033,n?-.94:-1.076,z,.146],
        [x-.258,n?-1.114-.068*Math.sin(i):-1.337-.07*Math.sin(i),z+.12,.004]],i%2?base:hair,.83);
    }
    if(m){
      path([[.71,.66,-.3,.15],[1,-.38,-.4,.32],[.96,-1.05,-.36,.41],[1.16,-1.83,-.35,.27],[.92,-2.36,-.23,.006]],base,.9);
    }
    // Side locks framing the face.
    path([[.16,.975,.35,.03],[.77,.67,.40,.22],[.967,.12,.324,.194],
      [m?1.13:1.02,-.45,.29,.161],[m?1.04:.926,-.82,.32,.115],
      [m?.826:.69,n?-1.006:-1.14,.28,.002]],base,.82);
    path([[.41,.84,.46,.048],[.86,.52,.45,.16],[.899,-.042,.425,.132],
       [m?.914:.841,-.597,.44,.103],[m?1.11:.671,-.82,.46,.052],
       [m?1.05:.57,n?-.881:-1,.505,.002]],light,.62);
    path([[.795,.432,.47,.03],[.84,-.083,.547,.068],[.784,-.53,.536,.063],
          [.61,-.77,.541,.003]],hair,.55);
    path([[.912,.404,.455,.018],[1.049,.011,.43,.031],[1.107,-.526,.347,.037],
          [1.052,-.845,.4,.016],[.874,-1.017,.405,.001]],light,.48);
    path([[.85,.337,.578,.021],[.779,-.24,.607,.029],[.702,-.536,.612,.018],
          [.582,-.699,.565,.002]],light,.51);
    if(m) {
      path([[.24,1.026,.42,.04],[.58,.81,.62,.208],[.831,.33,.58,.188],
        [1.046,.003,.55,.124],[1.128,-.284,.522,.064],[1.001,-.476,.5,.005]],light);
      path([[.5,.65,.56,.05],[.727,.23,.69,.083],[.934,.01,.58,.094],
        [1.165,-.026,.44,.065],[1.24,-.26,.389,.036],[1.185,-.37,.432,.002]],hair,.6);
    }
    // Swept bangs above the eyebrows.
    const part=(n?.142:(r?-.19:-.068))*side;
    path([[part,1.091,.372,.062],[.413,.947,.529,.233],[.714,.721,.631,.183],
      [.918,.381,.551,.113],[1.10,.143,.321,.004]],base,.57);
    path([[part,1.083,.34,.094],[.348,.904,.58,.25],[.633,.619,.66,.238],
      [.762,.281,.631,.176],[.901,.042,.55,.106],[1.071,-.009,.35,.002]],hair,.63);
    path([[part,1.04,.41,.107],[.33,.79,.781,.193],[.56,.514,.754,.153],
      [.723,.24,.68,.092],[.923,.156,.52,.005]],light,.54);
    path([[part,1.04,.425,.04],[.276,.681,.851,.108],[.462,.513,.833,.082],
      [.708,.26,.704,.001]],hair,.61);
  }
  if(n) {
    lock(head,hair,[[.175,1.086,.321,.039],[.071,.902,.679,.152],
      [-.037,.692,.84,.111],[-.168,.435,.882,.042],[-.13,.286,.897,.001]]);
    lock(head,light,[[.13,1.016,.426,.068],[-.186,.97,.605,.183],[-.48,.65,.792,.174],
          [-.535,.235,.787,.083],[-.69,-.011,.68,.003]]);
    lock(head,hair,[[.113,1.02,.459,.018],[-.156,.813,.772,.103],[-.319,.572,.884,.103],
          [-.344,.261,.883,.043],[-.245,.086,.866,.003]]);
    {
      const pin=group(head,.746,.548,.789);
      pin.rotation.z=.40;pin.rotation.y=.615;
      line(pin,gold,[[-.205,0,-.008],[-.018,0,.026],[.169,0,.006]],.052);
      line(pin,'#ed6227',[[-.205,0,.021],[-.018,0,.051],[.169,0,.032]],.034);
      ball(pin,'#ffe6b4',.134,0,.06,.027,.027,.016);
      line(pin,'#e79b47',[[-.107,-.10,.038],[.024,-.1,.035],[.15,-.1,.035]],.018);
    }
  }
  if(r) {
    const tail=group(head,.585,.703,-.385);
    for(let i=0;i<6;i++) {
      const a=i/5;
      lock(tail,[light,base,hair][i%3],[[0,0,0,.11],[.36,.541-a*.233,.02-a*.32,.183],
       [.769-.182*a,.239-a*.286,-.069-a*.304,.194],[.669-a*.19,-.371,-.13-a*.238,.21],
       [.672-a*.219,-1.18,.05-a*.373,.151],[.817-a*.372,-1.59,.075-a*.325,.086],
       [.917-a*.523,-1.48-a*.47,.14-a*.281,.003]],[0,0,1],.766);
    }
    ball(tail,'#df397a',.121,.256,.167,.287,.211,.397).rotation.z=-.42;
    for(const [x,y,w] of [[-.687,.05,.135],[-.45,.141,.15],[-.187,.012,.136],[.015,.169,.085]]){
      lock(head,x<-.2?hair:light,[[-.155,1.007,.447,.084],[x*.74,.833,.707,w*1.54],
        [x,.51,.925-Math.abs(x)*.235,w*1.17],[x-.028,.276,.923-Math.abs(x)*.235,w*.67],
        [x+.055,y,.886-Math.abs(x)*.21,.002]],[0,0,1],.62);
    }
    line(head,hair,[[-.175,1.073,.161],[-.357,1.277,.175],[-.477,1.227,.215],[-.49,1.097,.297]],.015);
  }
  if(m) {
    lock(head,light,[[-.10,1.10,.323,.063],[.04,.905,.685,.137],[.20,.693,.82,.086],[.304,.35,.84,.002]]);
    for(const sgn of [-1,1]) {
      lock(head,lighten(hair,.19),[[.414*sgn,.824,.762,.001],[.701*sgn,.556,.80,.018],[.858*sgn,.327,.73,.011],[1.09*sgn,.238,.57,.001]]);
    }
  }
  // Silk highlights follow the curvature of each strand, even in profile.
  for(const part of head.children.slice(start))part.traverse(child=>{
    if(!child.isMesh || child.geometry.type!=='BufferGeometry')return;
    const geo=child.geometry,mat=child.material,pos=geo.attributes.position;
    const gloss=[],base=mat.color.clone(),sample=new T.Color();
    const crown=pos.count===65*21, count=crown?64:18;
    const sheen=new T.Color('#ffefe7');
    for(let i=0;i<pos.count;i++) {
      const x=pos.getX(i), y=pos.getY(i);
      const w=crown?.95:Math.abs(Math.sin(TAU*(i%(count+1))/count));
      const shine=y-.645+.235*x*x+Math.sin(11*x)*.024;
      const stripe=Math.exp(-shine*shine/.017);
      const edge=Math.exp(-((shine+.011)**2)/.0025);
      const g=Math.pow(w,5);
      const tone=.61+w*.444+g*.095+stripe*g*.32-.21*Math.exp(-((y+.47)**2)/.13);
      sample.copy(base).multiplyScalar(tone).lerp(sheen,.032*g*stripe+.076*g*edge);
      gloss.push(sample.r,sample.g,sample.b);
    }
    mat.color.set(0xffffff);mat.vertexColors=true;mat.roughness=.54;
    geo.setAttribute('color',new T.Float32BufferAttribute(gloss,3));
  });
}
function accessories(h,s) {
  if(!s.accessory)return;
  if(s.id==='nika') {
    const frame='#372c3a';
    const glasses=group(h,0,-.142,.972);
    for(const dir of [-1,1]) {
      const rim=group(glasses,.395*dir,0,-.087);
      rim.rotation.z=dir*.063;rim.rotation.y=dir*.247;
      line(rim,frame,[[-.325,.124,0],[-.317,.197,0],[-.185,.222,0],[.203,.222,0],
        [.309,.194,0],[.326,.134,0],[.3,-.099,0],[.257,-.169,0],[.143,-.19,0],
        [-.171,-.19,0],[-.276,-.147,0],[-.315,-.041,0]],.020,true);
      line(rim,'#bc8672',[[-.307,-.03,.01],[-.249,-.16,.01],[-.087,-.19,.01],[.191,-.185,.01],[.276,-.134,.01]],.008);
      line(rim,frame,[[.317*dir,.135,0],[.442*dir,.145,-.057],[.541*dir,.141,-.354]],.023);
      ball(rim,'#f3bb77',.329*dir,.135,.014,.028,.021,.017);
    }
    line(glasses,frame,[[-.075,.067,-.007],[-.042,.086,.005],[.042,.086,.005],[.075,.067,-.007]],.021);
  }
  if(s.id==='mira')for(const dir of [-1,1]) {
    const x=dir*.968;
    ball(h,'#dc9d38',x,-.38,.544,.047);
    line(h,'#c18640',[[x,-.38,.544],[x,-.61,.547]],.012);
    const gem=mesh(h,new T.OctahedronGeometry(.073,0),'#f4cb7f',x,-.595,.547);
    gem.scale.y=1.69;
    ball(h,'#fff6da',x,-.737,.562,.035);
  }
}
function wardrobe(parent,s) {
  const root=group(parent),fabric=s.outfit,ink='#2e293b',cream='#fff0da',gold='#ecb75f';
  const shadow=color(fabric,.46),light=color(fabric,1.18);
  const casual=s.style==='casual', fantasy=s.style==='fantasy';
  // Wide shoulders, rounded upper chest and upright neck.
  lathe(root,fabric,[[1.27,-2.62,.625],[1.281,-2.16,.624],[1.2,-1.815,.58],[1.011,-1.591,.52],
     [.609,-1.43,.426],[.404,-1.367,.234],[.269,-1.354,.194]]);
  const neck=lathe(root,'#ffffff',[[.284,-1.55,.231],[.226,-1.21,.198],[.265,-.759,.272]]);
  const position=neck.geometry.attributes.position,neckColors=[];
  for(let i=0;i<position.count;i++){
    const c=new T.Color('#b46353').lerp(new T.Color('#f5bb9e'),clamp((-position.getY(i)-.977)*2.65,0,1));
    neckColors.push(c.r,c.g,c.b);
  }
  neck.geometry.setAttribute('color',new T.Float32BufferAttribute(neckColors,3));
  neck.material.vertexColors=true;
  if(casual) {
    for(const i of [-1,1]){
      const hood=ball(root,color(fabric,.64),.659*i,-1.441,.012,.548,.31,.521);
      hood.rotation.z=-i*.499;
      line(root,light,[[.953*i,-1.66,.319],[.864*i,-1.585,.449],[.678*i,-1.429,.543],
                     [.481*i,-1.44,.55],[.227*i,-1.606,.583],[0,-1.658,.6]],.107);
      ball(root,ink,.299*i,-1.61,.674,.064,.043,.023);
      line(root,cream,[[.299*i,-1.615,.683],[.289*i,-1.767,.691],[.254*i,-2,.667]],.019);
      ball(root,gold,.254*i,-2,.667,.027,.063,.029);
    }
    lathe(root,cream,[[.326,-1.681,.503],[.34,-1.42,.409],[.309,-1.304,.29]]);
  } else if (fantasy) {
    lathe(root,cream,[[.452,-2.6,.713],[.381,-1.731,.651],[.314,-1.35,.405],[.315,-1.132,.312]]);
    for(const i of [-1,1]){
      const side=ball(root,fabric,.653*i,-1.706,.065,.75,.325,.575);
      side.rotation.z=-i*.581;
      line(root,shadow,[[.369*i,-1.221,.356],[.457*i,-1.481,.543],[.648*i,-1.746,.633],
        [.921*i,-1.884,.573],[1.288*i,-1.892,.303]],.111);
      line(root,gold,[[.361*i,-1.237,.485],[.413*i,-1.506,.659],[.642*i,-1.779,.751],
           [.895*i,-1.89,.707],[1.267*i,-1.892,.435]],.018);
      line(root,gold,[[.389*i,-1.532,.656],[.239*i,-1.61,.703],[0,-1.624,.744]],.031);
      for(let k=0;k<4;k++){
        const bead=ball(root,gold,i*(.501+k*.122),-1.583-k*.063,.706-.01*k,.019,.055,.02);
        bead.rotation.z=i*(-.561+k*.188);
      }
    }
    ball(root,gold,0,-1.635,.77,.15,.19,.075);
    ball(root,shadow,0,-1.635,.815,.117,.15,.058);
    ball(root,'#55c9b2',0,-1.635,.852,.084,.118,.053);
    ball(root,'#fff5cd',-.026,-1.59,.902,.023);
  } else {
    lathe(root,ink,[[.495,-2.624,.776],[.484,-1.9,.699],[.433,-1.54,.734],[.369,-1.341,.523],[.328,-1.064,.319]]);
    for(let i=-5;i<=5;i++) {
      const a=i/5*1.418;
      line(root,'#4e4354',[[.329*Math.sin(a),-1.081,.324*Math.cos(a)],[.35*Math.sin(a),-1.25,.408*Math.cos(a)]],.008);
    }
    for(const i of [-1,1]) {
      const pts=[[.647,-1.157,.159,.097],[.528,-1.354,.454,.185],[.478,-1.611,.607,.198],[.351,-2.072,.70,.178],[.332,-2.53,.783,.201]];
      lock(root,light,pts.map(([x,...rest])=>[x*i,...rest]),[0,0,1],.603);
      line(root,shadow,[[.644*i,-1.165,.261],[.439*i,-1.363,.566],[.32*i,-1.647,.7],[.20*i,-2.04,.778],[.133*i,-2.33,.78]],.018);
      line(root,ink,[[.878*i,-1.5,.263],[.943*i,-1.668,.344],[1.042*i,-1.958,.428],[1.101*i,-2.39,.42]],.067);
      ball(root,'#f8eee0',.437*i,-1.604,.737,.049,.048,.025);
    }
    for (const dir of [-1,1]){
      line(root,'#71657a',[[.275*dir,-1.545,.556],[.135*dir,-1.655,.714],[0,-1.689,.756]],.009);
      line(root,'#e5e0dc',[[.989*dir,-1.756,.435],[1.016*dir,-1.861,.469],[1.045*dir,-1.986,.499]],.011);
    }
    const pendant=mesh(root,new T.OctahedronGeometry(.052),gold,0,-1.746,.749);
    pendant.scale.y=1.38;
    const pin=mesh(root,new T.TorusGeometry(.117,.022,6,6),gold,.68,-1.884,.589);
    pin.rotation.y=.27;
    ball(root,'#cc5e29',.68,-1.884,.584,.102,.095,.037);
    line(root,cream,[[.665,-1.817,.626],[.713,-1.874,.626],[.655,-1.942,.626]],.014);
  }
  if(s.id==='rin' && s.accessory) {
    for(const i of [-1,1]) {
      const phone=group(root,.644*i,-1.479,.59);
      phone.rotation.y=.497*i;phone.rotation.z=i*.423;
      ball(phone,ink,0,0,0,.329,.407,.244);
      ball(phone,'#514260',0,0,.117,.281,.356,.173);
      ball(phone,'#eb578f',0,0,.188,.243,.31,.12);
      ball(phone,ink,0,0,.236,.205,.27,.11);
      ball(phone,'#ae89d3',0,0,.343,.017,.089,.009);
      ball(phone,'#ae89d3',-.065,0,.34,.014,.051,.011);
      ball(phone,'#ae89d3',.065,0,.34,.014,.051,.011);
    }
  }
  if(s.id==='mira') {
    const braid=group(root,-.716,-.862,.451);
    for(let k=0;k<9;k++) {
      const a=k/8, x=.118*Math.sin(PI*a*1.67),side=k%2?-1:1;
      const braidLock=ball(braid,color(s.hair,side>0?1.13:.88),x+side*.075,-a*.975,.39*Math.sin(a*1.67),
        .177-.047*a,.276-.07*a,.158-.045*a);
      braidLock.rotation.z=-side*.797;
    }
    ball(braid,ink,-.08,-1.106,.394,.153,.078,.147);
    ball(braid,gold,-.08,-1.105,.51,.053);
    lock(braid,s.hair,[[-.088,-1.111,.384,.093],[-.077,-1.285,.378,.15],[-.147,-1.514,.421,.022]]);
  }
  return root;
}

function build(parent,s) {
  const model=group(parent);
  const clothes=wardrobe(model,s);
  const head=group(model);
  const painter=facePainter(s.eyes,s.id);
  const skin=new T.MeshStandardMaterial({map:painter.texture,roughness:.92});
  lathe(head,skin,[[.002,-.989,.003],[.165,-.964,.212],[.394,-.869,.408],[.616,-.722,.611],
    [.796,-.529,.731],[.894,-.296,.815],[.927,-.039,.832],[.92,.183,.828],
    [.827,.475,.762],[.651,.742,.613],[.351,.928,.361],[.003,.99,.001]],0,true);
  for(const i of [-1,1]){
    ball(head,'#eaa38d',.905*i,-.202,0,.144,.212,.118);
    ball(head,'#c67563',.937*i,-.219,.081,.088,.128,.043);
  }
  hairRig(head,s);
  accessories(head,s);
  return {model,clothes,head,painter};
}

export function createAvatar(host, settings) {
  const scene=new T.Scene();
  const camera=new T.OrthographicCamera(-1.75,1.75,1.54,-2.07,.1,18);
  camera.position.set(0,0,8);
  const renderer=new T.WebGLRenderer({alpha:true,antialias:true,powerPreference:'low-power'});
  const canvas=renderer.domElement;
  canvas.style.cssText='display:block;width:100%;height:100%;touch-action:pan-y;cursor:grab';
  canvas.tabIndex=0;
  canvas.setAttribute('aria-label','3D-персонаж. Enter для приветствия. Для поворота перетаскивайте мышью или нажимайте стрелки. Домой — клавиша Home.');
  canvas.onfocus=()=>{if(!canvas.matches(':focus-visible'))return;canvas.style.outline='2px solid #aa5a7c';canvas.style.outlineOffset='-3px';};
  canvas.onblur=()=>{canvas.style.outline='';};
  host.append(canvas);
  const light=(x,y,z,hex,power)=>{
    const l=new T.DirectionalLight(hex,power);l.position.set(x,y,z);scene.add(l);
  };
  scene.add(new T.HemisphereLight('#fff8ff','#ffc8c2',1.73));
  light(-3,4,5,'#fff7ee',1.89);
  light(3,2,-3,'#ffecdb',3.65);
  light(-4,.85,-4,'#e3dbff',1.97);
  light(4,-1,3,'#e2edff',.52);
  const root=group(scene);
  let visible=true,needsBuild=false;
  let current={...settings},rig=build(root,current),drag=null,mode='idle';
  let requested=0,last=0,dead=false,yaw=-.103,pitch=0,rot=yaw,tilt=0,aimX=0,aimY=0,tx=0,ty=0;
  let smile=.29,brow=0,flush=0,open=0;
  const start=performance.now();
  function resize(){
    const w=host.clientWidth,h=host.clientHeight;
    if(!w||!h||dead)return;
    const ar=w/h,scale=Math.min(1.235,Math.max(1,.80/ar)),h2=1.82*scale;
    camera.top=h2-.27;camera.bottom=-h2-.27;
    camera.left=-h2*ar;camera.right=h2*ar;camera.updateProjectionMatrix();
    renderer.setPixelRatio(Math.min(1.75,Math.max(1.4,window.devicePixelRatio || 1)));
    renderer.setSize(w,h,false);requestRender();
  }
  function requestRender(){if(!requested && !dead && visible)requested=requestAnimationFrame(tick);}
  function tick(now) {
    requested=0;
    if(dead)return;
    if(now-last<29){requestRender();return;}
    last=now;
    // Coalesce rapid color-picker updates into a single rebuild per frame.
    if(needsBuild){
      needsBuild=false;
      dispose(rig.model);rig=build(root,current);
    }
    const motion=current.motion!==false,t=motion?(now-start)*.001:0;
    const bond=(clamp(current.level || 1,1,5)-1)*.25;
    const happy=mode==='happy', warm=mode==='warm', thinking=mode==='thinking',talk=mode==='talking';
    const grin=thinking?.04:happy?1:warm?.84:(current.id==='rin'?.44:.18)+bond*.48;
    const speak=talk?.52+.31*Math.sin(t*21)+.16*Math.sin(t*10):happy?.62:warm?.22:0;
    const warming=warm?1:happy?.76:.04+bond*.52;
    const k=motion ? .24 : 1;
    smile+=(grin-smile)*k;open+=(speak-open)*(motion?.44:1);
    brow+=((thinking?1:happy?.63:talk?.55:bond*.22)-brow)*k;
    flush+=(warming-flush)*k;
    rot+=(yaw-rot)*.35;tilt+=(pitch-tilt)*.35;
    tx+=((thinking?-.44:aimX)-tx)*k;ty+=((thinking?-.58:aimY)-ty)*k;
    const phase=t%4.17;
    const blink=clamp(1-Math.abs(phase-3.51)/.112,0,1);
    rig.painter.draw(blink,tx,ty,smile,open,brow,flush);
    root.rotation.y=rot;
    root.rotation.x=tilt;
    rig.head.rotation.y=motion?Math.sin(t*.81)*.026+tx*.08:0;
    rig.head.rotation.x=motion?Math.sin(t*1.417)*.014+ty*.061+(talk?Math.sin(t*9)*.021:0):0;
    rig.head.rotation.z=.034+(motion?Math.sin(t*.69)*.03:0)+brow*.058-flush*.113;
    rig.head.position.y=.016*Math.sin(t*1.832);
    rig.clothes.position.y=.029*Math.sin(t*1.832-.151);
    renderer.render(scene,camera);
    if(motion||Math.abs(rot-yaw)+Math.abs(tilt-pitch)+Math.abs(speak-open)>.008)requestRender();
  }
  function move(e) {
    if(drag && e.pointerId===drag.id) {
      yaw=clamp(drag.a+(e.clientX-drag.x)*.006,-1.385,1.385);
      pitch=clamp(drag.b+(e.clientY-drag.y)*.003,-.215,.20);requestRender();
    } else if(current.motion) {
      const r=canvas.getBoundingClientRect();
      aimX=clamp((e.clientX-r.left-r.width*.5)/(r.width||1),-1,1);
      aimY=clamp((e.clientY-r.top-r.height*.38)/(r.height||1),-1,1);
    }
  }
  canvas.onpointerdown=e=>{
    drag={id:e.pointerId,x:e.clientX,y:e.clientY,a:yaw,b:pitch};
    canvas.setPointerCapture(e.pointerId);canvas.style.cursor='grabbing';
  };
  canvas.onlostpointercapture=()=>{drag=null;canvas.style.cursor='grab';};
  canvas.ondblclick=()=>{yaw=-.103;pitch=0;requestRender();};
  canvas.onkeydown=e=>{
    if(e.ctrlKey||e.altKey||e.metaKey)return;
    switch(e.key){
      case 'ArrowLeft': yaw=Math.max(yaw-.17,-1.385);break;
      case 'ArrowRight': yaw=Math.min(yaw+.17,1.385);break;
      case 'ArrowUp': pitch=Math.max(pitch-.05,-.215);break;
      case 'ArrowDown': pitch=Math.min(pitch+.05,.20);break;
      case 'Home': yaw=-.103;pitch=0;break;
      default:return;
    }
    e.preventDefault();requestRender();
  };
  window.addEventListener('pointermove',move,{passive:true});
  const obs=new ResizeObserver(resize);obs.observe(host);resize();
  const watcher=new IntersectionObserver(([entry])=>{
    visible=entry.isIntersecting;
    if(visible)requestRender();
  });
  watcher.observe(canvas);
  return {
    update(s) {
      if(dead)return;
      const next={...current,...s};
      if(['id','hair','eyes','style','outfit','accessory'].some(k=>next[k]!==current[k])){
        if(next.id!==current.id){yaw=-.103;pitch=0;mode='idle';}
        needsBuild=true;
      }
      current=next;requestRender();
    },
    setMood(m){mode=m;requestRender();},
    destroy(){
      if(dead)return;dead=true;
      cancelAnimationFrame(requested);obs.disconnect();watcher.disconnect();
      window.removeEventListener('pointermove',move);
      dispose(rig.model);renderer.dispose();renderer.forceContextLoss();canvas.remove();
    }
  };
}
