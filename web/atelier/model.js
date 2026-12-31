/*
 * Companion Atelier / full-length characters, local +Y up, camera on +Z.
 * All meshes are made here. Body & tailoring share the same parametric surface.
 * Colors and highlights are baked to linear vertex colors for unlit GLB viewers.
 */
import * as T from '../vendor/three.module.js';
const {sin,cos,PI,exp,abs,sqrt,pow}=Math, TAU=2*PI;
const clamp=(x,a=0,b=1)=>Math.max(a,Math.min(x,b));
const vec=p=>new T.Vector3(...p), rgb=c=>new T.Color(c);
const sides=[-1,1],ink='#26152a',black='#31263b', ivory='#fff3e5';
const mix=(c,d,t)=>rgb(c).lerp(rgb(d),t), mult=(c,t)=>rgb(c).multiplyScalar(t);
function group(parent,name,x=0,y=0,z=0){
  const g=new T.Group();g.name=name;g.position.set(x,y,z);parent?.add(g);return g;
}
function sample(rows,t){
  const k=clamp(t)*(rows.length-1), i=Math.min(Math.floor(k),rows.length-2), v=k-i;
  let a=rows[Math.max(i-1,0)],b=rows[i],c=rows[i+1],d=rows[Math.min(i+2,rows.length-1)];
  return b.map((x,j)=>x+(c[j]-x)*v*v*(3-2*v)+.48*v*(1-v)*((c[j]-a[j])*(1-v)+(b[j]-d[j])*v));
}
function grid(n,m,fn,loop=true){
  const points=[],idx=[],uv=[];
  for(let j=0;j<=m;j++)for(let i=0;i<=n;i++){
    let u=i/n,v=j/m,p=fn(u,v);
    points.push(...p.slice(0,3));uv.push(p[3]??u,p[4]??v);
    if(i<n&&j<m){const q=j*(n+1)+i;idx.push(q,q+1,q+n+1,q+1,q+n+2,q+n+1)}
  }
  const geo=new T.BufferGeometry();
  geo.setAttribute('position',new T.Float32BufferAttribute(points,3));
  geo.setAttribute('uv',new T.Float32BufferAttribute(uv,2));
  geo.setIndex(idx);geo.computeVertexNormals();
  const no=geo.attributes.normal;
  if(loop)for(let j=0;j<=m;j++){
    const a=j*(n+1),b=a+n;
    const N=new T.Vector3().fromBufferAttribute(no,a).add(new T.Vector3().fromBufferAttribute(no,b)).normalize().toArray();
    no.setXYZ(a,...N);no.setXYZ(b,...N);
  }
  return geo;
}
function piece(parent,name,geo,c,kind='satin',shade=null,tex=null){
  const pos=geo.attributes.position,no=geo.attributes.normal,uv=geo.attributes.uv;
  const colors=[],light=rgb('#ffeccc'),dark=rgb('#99546a');
  const base=rgb(c);
  for(let i=0;i<pos.count;i++){
    let x=no.getX(i),y=no.getY(i),z=no.getZ(i),p=pos.getX(i),q=pos.getY(i),r=pos.getZ(i);
    const d=-.39*x+.59*y+.705*z;
    const rim=pow(clamp(1-abs(z)),3)*clamp(y+.4);
    let col=base.clone();
    if(kind==='skin'||kind==='face'){
      const delta=kind==='face'?.07:.265;
      col.lerp(dark,(1-clamp((d+.16)*3.2))*delta+(1-clamp(z*.74+.45))*.085);
      col.multiplyScalar(.90+.134*clamp(d)+.036*clamp(z));
      col.lerp(light,rim*.286);
      if(kind==='skin'){
        const edge=pow(clamp(1-abs(z)),3);
        col.multiplyScalar(.938+.084*clamp(d*8-.644)-.158*edge);
        col.lerp(rgb('#ffb897'),.052*clamp(z)*clamp(y+.4));
      }
    }else if(kind==='metal'){
      const stripe=sin(y*11+z*3-x*3);
      col.multiplyScalar(.24+.64*clamp(d)+.44*stripe).lerp(light,.75*pow(clamp(stripe),5)+rim*.21);
    }else if(kind!=='flat'){
      const h=pow(clamp(-.25*x+.31*y+.915*z),kind==='leather'?23:11);
      col.multiplyScalar(.44+.30*clamp(5*d+.85)+.32*clamp(d))
        .lerp(light,rim*(kind==='hair'?.22:.13)+h*(kind==='leather'?.18:kind==='satin'?.054:0));
    }
    if(shade)shade(col,p,q,r,uv.getX(i),uv.getY(i),x,y,z);
    colors.push(clamp(col.r),clamp(col.g),clamp(col.b));
  }
  geo.setAttribute('color',new T.Float32BufferAttribute(colors,3));
  const mat=new T.MeshBasicMaterial({vertexColors:true,side:T.DoubleSide,map:tex});
  mat.name=kind;
  const mesh=new T.Mesh(geo,mat);mesh.name=name;parent.add(mesh);
  const expanded={
    'Face':.009,'Sculpt • torso':.009,'Upper arm':.008,'Forearm':.008,
    'Sleeve':.009,'Welt':.009,'Oversleeve':.01,'Gauntlet':.009,
    'Leg':.008,'Stocking':.007,'Sole':.009,'Boot':.009,'Palm':.006,'Digit':.004,
    'Crown':.01,'Lock':.006,'Skirt':.01,'Sweetheart bodice':.008,'Midnight suit':.008,
    'Rib crop top':.008,'Belt':.008
  }[name];
  if(expanded){
    const outline=new T.BufferGeometry();
    const points=pos.clone();
    for(let i=0;i<points.count;i++){
      points.setXYZ(i,pos.getX(i)+no.getX(i)*expanded,pos.getY(i)+no.getY(i)*expanded,pos.getZ(i)+no.getZ(i)*expanded);
    }
    outline.setAttribute('position',points);outline.setIndex(geo.index);
    outline.setAttribute('normal',no);
    const color=kind==='skin'||kind==='face'?mix(c,'#5b1d32',.88):mix(c,'#251321',.957);
    const shell=new T.Mesh(outline,new T.MeshBasicMaterial({color,side:T.BackSide}));
    shell.name=shell.material.name='Outline';shell.userData.outline=true;mesh.add(shell);
  }
  return mesh;
}
function loft(parent,name,rows,c,kind='satin',deform=null,shade=null,n=40,m=(rows.length-1)*3){
  let a;
  const geo=grid(n,m,(u,v)=>{
    if(!u)a=sample(rows,v);
    const [y,rx,rz,zc=0,xc=0]=a,ph=TAU*(u-.5);
    const p=[xc+rx*sin(ph),y,zc+rz*cos(ph)];
    return deform?deform(p,ph,v,u):p;
  });
  return piece(parent,name,geo,c,kind,shade);
}
function bead(parent,c,x,y,z,w,h=w,d=w,kind='metal',name='Bead'){
  const mesh=piece(parent,name,new T.SphereGeometry(1,16,12),c,kind);
  mesh.position.set(x,y,z);mesh.scale.set(w,h,d);return mesh;
}
function strand(parent,c,ps,r=.012,closed=false,kind='flat',name='Piping',seg=3){
  const path=new T.CatmullRomCurve3(ps.map(vec),closed,'catmullrom',.46);
  return piece(parent,name,new T.TubeGeometry(path,ps.length*seg,r,7,closed),c,kind);
}
function gem(parent,c,x,y,z,w,h=w,d=.04){
  const m=piece(parent,'Cut crystal',new T.OctahedronGeometry(1,0),c,'metal');
  m.scale.set(w,h,d);m.position.set(x,y,z);return m;
}
function bezel(parent,c,x,y,z,w,h=w,n=6,rad=.013,angle=0){
  return strand(parent,c,Array.from({length:n},(_,i)=>[x+w*sin(TAU*i/n+angle),y+h*cos(TAU*i/n+angle),z]),rad,true,'metal','Setting');
}
export const palettes={
  nika:{hair:'#352633',eyes:'#df8629',outfit:'#f2e3d8',style:'classic'},
  rin:{hair:'#662749',eyes:'#bf60da',outfit:'#633455',style:'casual'},
  mira:{hair:'#f2d2b8',eyes:'#57915e',outfit:'#10524d',style:'fantasy'},
  yoruichi:{hair:'#512856',eyes:'#ffaa2e',outfit:'#bd9ae4',style:'summer'},
  storm:{hair:'#472357',eyes:'#ffb524',outfit:'#3a214d',style:'battle'}
};
function makeup(s){
  const cv=document.createElement('canvas');cv.width=cv.height=1024;
  const ctx=cv.getContext('2d',{alpha:false}),tex=new T.CanvasTexture(cv);
  tex.name='Face • expression';tex.colorSpace=T.SRGBColorSpace;tex.generateMipmaps=true;
  const {id,skin,eyes,deep}=s;
  function paint(path,c){ctx.fillStyle=c;ctx.fill(new Path2D(path))}
  function line(path,c,w){ctx.lineWidth=w;ctx.lineCap='round';ctx.strokeStyle=c;ctx.stroke(new Path2D(path))}
  function dot(x,y,w,h,c){ctx.fillStyle=c;ctx.beginPath();ctx.ellipse(x,y,w,h,0,0,TAU);ctx.fill()}
  function glow(x,y,w,h,c){
    let g=ctx.createRadialGradient(x,y,0,x,y,w);g.addColorStop(0,c);g.addColorStop(1,c.slice(0,7)+'00');
    ctx.save();ctx.translate(x,y);ctx.scale(1,h/w);ctx.translate(-x,-y);dot(x,y,w,w,g);ctx.restore();
  }
  function grad(y0,y1,stops){let g=ctx.createLinearGradient(0,y0,0,y1);for(let t of stops)g.addColorStop(...t);return g}
  const liner='#291220',lashes='#1a0b1c',brow='#'+mult(s.hair,.36).getHexString(),pink=deep?'#873534':'#be5d51';
  const rin=id==='rin',mira=id==='mira';
  let prev='';
  function draw(blink=0,look=0,vertical=0,smile=.34,open=0,arch=0,flush=0,wink=0){
    const key=[blink,look,vertical,smile,open,arch,flush,wink].map(v=>Math.round(v*18)).join('_');
    if(prev===key)return;prev=key;
    ctx.setTransform(1.024,0,0,1.024,512,512);ctx.fillStyle=skin;ctx.fillRect(-500,-500,1000,1000);
    ctx.fillStyle=grad(-360,104,[[0,'#76304dad'],[.64,'#ac434328'],[1,'#b8331900']]);ctx.fillRect(-500,-500,1000,700);
    // Warm occlusion at the cheek and a subtle asymmetric nose.
    glow(0,166,43,38,deep?'#8f312968':'#ef706465');
    paint('M6 138Q-16 164 -17 173L3 188Q-5 173 6 138',deep?'#632333aa':'#b8554699');
    dot(3,158,5,4,'#ffe8cd');line('M-6 177l6 3',pink,2);
    for(const side of sides){
      ctx.save();ctx.scale(side,1);
      glow(260,169,170,89,(deep?'#ff6463':'#fe614d')+Math.floor(85+flush*130).toString(16));
      glow(248,161,118,39,'#ff74665a');
      ctx.globalAlpha=.4+flush*.54;
      for(let j=0;j<6;j++)line('M'+(204+j*18)+' '+(157+Math.sin(j)*4)+'l-6 13',pink,1.6);
      ctx.globalAlpha=1;
      dot(251,141,7,2.1,'#fff6e3cb');dot(266,139,3,2,'#fff7efba');
      ctx.translate(186,61);ctx.rotate(deep?-.175:mira?-.025:rin?-.091:-.132);
      const shut=side===1?Math.max(blink,wink):blink;
      ctx.save();ctx.translate(0,-arch*(side===1?26:13));ctx.rotate(deep?-.15:.02);
      paint('M-106 -93 Q-30 -146 107 -90 Q24 -125 -33 -109 Q-76 -97 -94 -84 Q-103 -83 -106 -93',brow);
      ctx.restore();
      ctx.scale(1,rin?1.13:deep?.85:.96);
      glow(4,-38,144,63,deep?'#6a26366c':'#b03b395a');
      if(shut<.9){
        ctx.save();ctx.translate(0,shut*29);ctx.scale(1,1-shut);
        let shape='M-121 28 Q-66 -80 53 -58 Q98 -52 119 -39 Q107 45 33 60 Q-68 69 -121 28Z';
        paint(shape,grad(-56,60,[[0,'#786074'],[.29,'#c7bac7'],[.50,'#fff4ee'],[1,'#fffefa']]));
        ctx.save();ctx.clip(new Path2D(shape));ctx.translate(-9+side*look*32,vertical*24-8);
        let ir=deep?63:rin?78:70;
        dot(0,-4,ir+5,84,liner);
        dot(0,-4,ir,78,grad(-61,72,[[0,'#150c24'],[.43,'#'+mult(eyes,.27).getHexString()],[.79,eyes],[1,'#'+mix(eyes,'#fff5a9',.65).getHexString()]]));
        for(let i=-9;i<=9;i++){
          let a=i*.182,w=sin(a)*ir,h=cos(a)*75;
          line('M'+w*.76+' '+h*.76+'L'+w*.94+' '+h*.93,'#fff9bb70',i%3===0?3.7:1.75);
        }
        dot(0,-8,deep?17:31,48,'#281229');
        dot(0,-5,deep?11:21,36,'#120a1a');
        line('M-40 36Q-5 67 34 44','#fff7a688',4);
        ctx.scale(side,1);dot(-30,-18,14,13,'#fffdfa');dot(-12,-38,5.5,4,'#fffffe');dot(35,32,8,7,'#fff4cc');dot(13,44,4,4,'#fffbdf');
        ctx.restore();
        line('M-88 -56Q-36 -85 16 -83',deep?'#673238':'#b06959',3.2);
        line('M-73 52Q-4 72 53 56Q106 40 122 -21',deep?'#5c2331':'#914046',3.4);
        for(let j=0;j<4;j++)line('M'+(71+j*10)+' '+(48-j*8)+'l'+(6+j*2)+' 6',liner,2.2);
        paint('M-128 36Q-76 -78 48 -69Q91 -66 108 -59Q131 -50 158 -75Q149 -47 119 -34Q114 -3 96 14Q110 -29 74 -44 Q-47 -78 -128 36',lashes);
        paint('M77 -59Q97 -63 104 -91Q108 -71 91 -54M101 -50 Q125 -65 129 -96Q135 -70 109 -47M113 -40Q135 -37 152 -52Q143 -30 116 -26M112 -28Q127 -18 137 -26Q123 -9 112 -15',liner);
        line('M-92 -18Q-43 -72 48 -61','#6b3645',2);
        ctx.restore();
      }else{
        paint('M-123 32 Q-9 -4 88 21 Q124 31 146 5 Q134 44 87 36 Q-5 8 -123 32',lashes);
        line('M75 26q17 16 31 15M103 25q17 10 29 5',liner,4);
        line('M-65 -3Q-7 -26 58 -12',pink,2);
      }
      if(mira&&side===1)dot(104,87,4,4,'#6f3a40');
      ctx.restore();
    }
    let y=269,w=68+smile*25,ey=y-22*smile;
    glow(0,y+6,w+25,34,deep?'#a1434b9e':'#ff716993');
    const lip='M-'+w+' '+(ey+2)+' Q-24 '+(y+3)+' 0 '+y+' Q29 '+(y+3)+' '+w+' '+(ey-3);
    const floor=y+12+open*91;
    paint(lip+' Q0 '+floor+' -'+w+' '+(ey+2),'#b55152');
    if(open>.02){
      const shape=lip+' Q0 '+(floor+open*44)+' -'+w+' '+(ey+2);
      paint(shape,'#692738');ctx.save();ctx.clip(new Path2D(shape));
      dot(0,y+open*61,60,open*33,'#f47978');dot(0,ey-5,w,13+smile*11,'#fffaf3');ctx.restore();
    }
    line(lip,deep?'#4b1625':'#80313b',4.4);dot(-w,ey+2,5,3.8,liner);dot(w,ey-3,5,3.7,liner);
    dot(-10,y+13+open*62,16,2.7,'#fff4dbcb');dot(14,y+12+open*62,4,2,'#fff6df');
    tex.needsUpdate=true;
  }
  draw();return {draw,tex};
}

// Sweep ribbon-like volumes from the parting to individual tips. The three
// pigment bands follow the local curvature and rotate with the model.
function tress(g,color,rows,depth=.46,axis=[0,0,1],kind='hair'){
  let arm,normal,p,r;
  const geo=grid(16,(rows.length-1)*5,(u,v)=>{
    if(!u){
      const a=sample(rows,v),t=vec(sample(rows,v+.0002)).sub(vec(sample(rows,v-.0002))).normalize();
      const f=vec(axis).cross(t).normalize();
      if(arm&&arm.dot(f)<0)f.negate();
      arm=f;normal=t.clone().cross(arm);
      p=vec(a);r=Math.max(.001,a[3]);
    }
    const a=TAU*u;
    return p.clone().addScaledVector(arm,r*cos(a)).addScaledVector(normal,r*depth*sin(a)).toArray();
  });
  return piece(g,'Lock',geo,color,kind,(c,x,y,z,u,v,nx,ny,nz)=>{
    let edge=abs(sin(u*TAU)),spec=exp(-(((v-.39-.055*cos(TAU*u))/.045)**2));
    c.multiplyScalar(.767+.325*edge+.11*sin(u*TAU*5)).lerp(rgb(ink),.62*pow(1-edge,3));
    if(kind==='hair'){
      let t=.168*spec*edge+.034*pow(clamp(ny),3);
      c.lerp(rgb('#ffdfda'),t).multiplyScalar(1-.19*v);
    }
  });
}
function features(head,s){
  const paint=makeup(s),{id,hair,deep,skin,metal}=s,N=id==='nika',R=id==='rin',M=id==='mira';
  const face=[[-.963,.005,.01,.46],[-.918,.15,.201,.411],[-.836,.303,.324,.331],[-.697,.511,.502,.216],[-.513,.714,.656,.134],[-.30,.823,.756,.064],[-.12,.85,.803,.012],[.139,.874,.839,0],[.44,.821,.791,-.02],[.73,.659,.639,-.025],[.917,.33,.32,-.028],[.98,.001,.001,0]];
  const geo=grid(96,66,(u,v)=>{
    const [y,rx,rz,zc]=sample(face,v),a=TAU*(u-.5),front=cos(a)>0;
    let x=rx*sin(a),z=zc+rz*cos(a);
    if(front){
      z+=.092*exp(-x*x/.007-(y+.318)**2/.009)+.044*exp(-x*x/.015-(y+.21)**2/.05)+.043*exp(-((abs(x)-.46)**2)/.068-(y+.29)**2/.032);
      z+=.03*exp(-x*x/.048-(y+.54)**2/.016)-.046*exp(-((abs(x)-.37)**2)/.051-(y+.098)**2/.019);
    }
    return [x*(deep?.973:1),y*(deep?1.04:1),z,front?.5+x/2:.998,front?.5+y/2:.61];
  });
  piece(head,'Face',geo,'#ffffff','face',null,paint.tex);
  for(const a of sides){
    bead(head,skin,a*.845,-.235,-.01,.126,.205,.117,'skin','Ear');
    bead(head,mult(skin,.6),a*.885,-.227,.079,.077,.134,.034,'skin');
    if(s.accessory!==false&&!deep){
      const x=a*.859;
      bead(head,metal,x,-.389,.12,.044);
      strand(head,metal,[[x,-.39,.12],[x,-.494,.178],[x,-.576,.20]],.011,false,'metal');
      if(!R)bezel(head,metal,x,-.631,.208,.063,.098,4);
      gem(head,M?'#fceac9':metal,x,-.631,.21,R?.075:.039,R?.136:.069);
    }
  }
  if(N&&s.accessory!==false){
    const frames=group(head,'Copper frames',0,-.106,.899);
    for(const a of sides){
      const p=[[.073,.052,.011],[.201,.086,.005],[.635,.136,-.102],[.723,.129,-.14],[.687,-.061,-.133],[.621,-.109,-.100],[.213,-.131,.003],[.134,-.102,.003]].map(([x,y,z])=>[a*x,y,z]);
      strand(frames,'#301d29',p,.015,true,'satin');
      strand(frames,'#352136',[p[3],[a*.853,.145,-.31],[a*.907,.104,-.791],[a*.858,.022,-.996]],.022);
      bead(frames,metal,a*.71,.091,-.127,.022);
    }
    strand(frames,black,[[-.093,.012,.02],[0,.049,.043],[.093,.012,.02]],.018);
  }
  return paint;
}
function coiffure(head,s){
  const {id,hair,metal,deep}=s,N=id==='nika',R=id==='rin',M=id==='mira';
  const colors=[hair,mult(hair,1.08),mult(hair,.70),mult(hair,.92),mult(hair,1.18)];
  const cap=grid(64,31,(u,v)=>{
    let a=(u-.5)*TAU,b=(1-v)*(2.65-1.56*pow(clamp(cos(a)),2))+.001;
    return [1.01*sin(a)*sin(b),.025+1.12*cos(b),-.115+1.051*cos(a)*sin(b)];
  });
  piece(head,'Crown',cap,mult(hair,.89),'hair');
  const locks=group(head,'Fringe');
  for(const a of sides){
    function l(p,i=0,d=.43){return tress(locks,typeof i==='number'?colors[i]:i,p.map(([x,y,z,w])=>[x*a,y,z,w]),d)}
    const part=a*(N?.146:R?-.135:0);
    for(let i=0;i<8;i++){
      const t=i/7,b=1.36+t*1.72,k=sin(b),z=cos(b)-.08;
      l([[.17,.975,-.21,.109],[.73*k,.68,.77*z,.25],[.936*k,.028,.995*z,.259],
        [(N?1.009:.955)*k,-.467,z*1.061,.234],[(N?.884:1.04)*k,-.841-.167*t,z-.015,.157],
        [(N?.56:M?1.26:.823)*k,N?-.883-.18*t:deep?-.94:-1.294-(i%3)*.129,z+.096,.001]],i%4,.61);
    }
    for(let i=0;i<3;i++){
      let m=i*.07;
      l([[part,1.095,.197,.082],[.419+m,.994,.411-m,.212],[.78+m,.635,.467-m,.182],[.964+m*.4,.031,.363-m,.165],
        [1.057+m*.45,-.427,.267-m,.106],[M?1.261:.924+m,-.79,.333-m,.06],[M?1.166:.64+m,-1.03-i*.071,.327-m,.001]],i,.49)
    }
    if(!deep){
      l([[part,1.05,.297,.126],[.404,.919,.55,.218],[.679,.615,.69,.189],[.833,.309,.59,.117],[.927,-.118,.46,.046],[.742,-.752,.511,.006]],1);
      l([[.81,.475,.606,.054],[.837,.067,.554,.061],[.752,-.405,.593,.042],[.572,-.779,.596,.002]],R?'#d9307a':hair,.53);
      l([[part,1.066,.33,.064],[.323,.825,.736,.153],[.561,.542,.756,.148],[.774,.266,.593,.094],[1.076,.007,.477,.004]],4);
    }
    if(M){
      l([[part,1.085,.343,.072],[.402,.862,.752,.223],[.718,.502,.708,.179],[.914,.27,.624,.154],[1.193,.067,.569,.12],[1.265,-.244,.416,.089],[1.09,-.435,.444,.002]],1);
      l([[.437,.734,.766,.041],[.804,.343,.714,.059],[1.196,.107,.639,.044],[1.361,-.091,.52,.028],[1.258,-.27,.55,.001]],4);
      for(let j=0;j<5;j++){
        let f=j*.109;
        l([[.79,.553,-.57,.14],[.93,-.42,-.45-f,.32],[.812,-1.296,-.68-f,.39],[1.22-f,-2.116,-.916-f,.386],[1.42-f,-2.81,-.77-f,.257],[1.242-f,-3.477,-.656-f,.142],[1.394-f,-3.949+f,-.684,.003]],j,.69);
      }
    }
    if(deep){
      l([[.021,1.086,.278,.102],[.364,.868,.618,.228],[.735,.492,.678,.225],[1.033,.239,.456,.142],[1.353,.292,.239,.003]],2);
      l([[.006,1.022,.407,.132],[.233,.686,.834,.221],[.676,.304,.796,.181],[.994,.198,.628,.111],[1.273,.353,.474,.003]],1);
      l([[.009,.879,.462,.056],[.257,.61,.834,.168],[.579,.314,.836,.126],[.943,.071,.603,.08],[1.184,.114,.357,.003]],0);
      l([[.755,.58,.507,.088],[.833,.019,.488,.144],[.765,-.433,.449,.099],[.779,-.874,.464,.066],[.643,-1.231,.491,.003]],3);
      l([[.233,.801,.738,.024],[.474,.45,.809,.048],[.832,.303,.689,.022],[1.158,.364,.472,.002]],4);
      l([[.687,.492,.663,.058],[.797,-.098,.55,.058],[.869,-.342,.488,.029],[.995,-.51,.413,.001]],1);
    }
  }
  if(M){
    for(let a of sides){
      tress(locks,colors[0],[[0,1.092,.42,.041],[.202*a,.849,.755,.119],[.425*a,.532,.856,.091],[.684*a,.264,.739,.04],[.809*a,.048,.568,.003]]);
      tress(locks,colors[1],[[0,1.062,.364,.051],[.133*a,.867,.698,.05],[.245*a,.626,.847,.027],[.407*a,.447,.851,.002]]);
    }
  }
  if(N||R){
    const p=N?.14:-.15;
    tress(locks,hair,[[p,1.117,.244,.079],[-.162,.963,.634,.191],[-.357,.637,.841,.172],[-.585,.269,.781,.102],[-.879,.075,.592,.059],[-1.126,.022,.408,.002]]);
    tress(locks,colors[1],[[p,1.101,.306,.094],[.024,.848,.746,.17],[-.134,.542,.936,.159],[-.223,.232,.925,.066],[-.315,.096,.866,.003]]);
    tress(locks,colors[2],[[p,1.041,.418,.061],[-.204,.794,.768,.118],[-.563,.35,.837,.074],[-.947,.11,.646,.002]]);
    tress(locks,hair,[[p,.867,.599,.055],[.065,.697,.85,.087],[.086,.447,.933,.055],[.189,.251,.921,.001]]);
    if(N){
      for(const y of [.405,.50]){
        strand(locks,'#c45b33',[[.568,y,.878],[.755,y+.068,.779],[.93,y+.148,.596]],.036,false,'metal');
        strand(locks,'#ffe8b3',[[.572,y+.014,.908],[.759,y+.081,.81],[.936,y+.164,.623]],.009);
      }
    }else{
      tress(locks,colors[1],[[-.17,1.064,.418,.051],[-.217,.819,.741,.187],[-.079,.41,.952,.216],[-.059,.063,.976,.11],[-.147,-.137,.885,.003]]);
      tress(locks,colors[3],[[-.139,1.112,.329,.045],[.185,.938,.759,.191],[.308,.604,.851,.172],[.309,.364,.951,.088],[.232,.199,.9,.002]]);
      tress(locks,colors[1],[[-.157,1.099,.388,.058],[.451,.769,.788,.13],[.868,.535,.615,.066],[1.153,.641,.282,.002]]);
    }
  }
  let pony;
  if(R||deep){
    const a=R?1:-1;pony=group(head,'Ponytail',a*(R?.548:.12),.76,-.55);
    bead(pony,mult(hair,.925),a*.244,.067,-.162,.405,.424,.448,'hair');
    bead(pony,R?'#fc4e9a':'#ffc974',0,.085,0,.47,.351,.431,'metal','Ribbon');
    for(let j=0;j<10;j++){
      const t=j/9,k=sin(j*3),z=cos(j*3);
      const pts=R?
        [[0,0,0,.136],[.28+.18*k,.544-.367*t,-.123-.46*t,.188],[.766+.13*k,.273-.36*t,-.322-.561*t,.226],[1.004-.433*t,-.261,-.301-.618*t,.244],[.786-.417*t,-1.208,-.338-.596*t,.174],[.90-.466*t,-1.689+.155*k,-.437-.581*t,.104],[1.189-.413*t,-1.664-.265*t,-.366-.463*t,.002]]:
        [[0,0,0,.123],[.244+.278*k,.658-.293*t,-.443-.278*t,.273],[.768+.43*k,-.007,-.944-.23*z,.36],[.948+.49*k,-1.388,-1.03-.329*z,.386],[1.462+.401*k,-2.879,-.786-.37*z,.335],[1.708+.401*k,-4.062-.51*t,-.722-.33*z,.201],[1.44+.439*k,-5.385+z*.693,-.476-.254*z,.088],[.902+k*.428,-5.74+z*.574,-.768-.431*z,.003]];
      tress(pony,colors[j%5],pts.map(([x,y,z,w])=>[a*x,y,z,w]),.68);
    }
  }
  return pony;
}

function body(g,s){
  const {style,skin,metal,outfit,deep}=s, N=style==='classic', R=style==='casual',M=style==='fantasy',Y=style==='summer',B=style==='battle';
  const pink='#ff438e',cloth=B||M?outfit:Y?'#fbf8ff':N?'#372a36':'#311f37',trim=R?pink:Y?'#cebbd8':B?'#684880':metal;
  const rows=[
    [6.99,.27,.25,-.016],[7.24,.961,.525,-.028],[7.56,1.203,.701,-.061],[7.91,1.257,.783,-.031],[8.23,1.206,.77,0],[8.74,.989,.623,.037],[9.235,.869,.568,.021],[9.62,.893,.582,.012],
    [10.08,1.017,.656,.009],[10.49,1.108,.717,.021],[10.935,1.154,.654,.024],[11.306,1.177,.594,.005],[11.594,1.317,.484,-.026],[11.828,1.274,.388,-.069],[11.97,.816,.348,-.082],[12.156,.375,.327,-.02],[12.412,.314,.322,.036],[12.978,.348,.337,.018]
  ];
  function torso(y,a,offset=0){
    let i=0;
    while(i<rows.length-2&&rows[i+1][0]<y)i++;
    const [,w,h,zc]=sample(rows,(i+clamp((y-rows[i][0])/(rows[i+1][0]-rows[i][0])))/(rows.length-1));
    let sp=sin(a),cp=cos(a),x=w*sp,z=h*cp+zc;
    if(cp>0){
      const f=abs(x),dx=(f-.514)/.667,dy=(y-10.835-.064*f)/.69;
      let rr=1-dx*dx-dy*dy;
      const relief=.574*pow(.5*(sqrt(rr*rr+.012)+rr),.762);
      z+=clamp(cp*1.67)*relief;
      z+=.032*exp(-((y-11.71-.081*f)**2)/.012)*clamp(cp*1.4);
      z-=.028*exp(-x*x/.008-(y-8.877)**2/.006);
      x+=sp*.117*exp(-((y-10.815)**2)/.221);
    }else{
      z-=.107*exp(-((y-7.763)**2)/.251)*sin(2*a)**2;
    }
    return [x+offset*sp,y,z+offset*cp*(cp>0?1.5:1)];
  }
  const shade=(c,x,y,z,u,v,nx,ny,nz)=>{
    let occlusion=clamp((y-11.92)*2.7)*clamp(1.47-abs(x)*2.65)*clamp(13-y);
    c.lerp(rgb(deep?'#692635':'#b7665b'),.46*occlusion);
    const shine=z>0&&!Y?exp(-((abs(x)-.632)**2)/.004-(y-11.293)**2/.002):0;
    if(z>0){
      const collar=exp(-((y-11.689-.064*abs(x))**2)/.003)*clamp(abs(x)*2.8);
      c.lerp(rgb(deep?'#6b282c':'#d18b70'),collar*.263);
      c.multiplyScalar(1-.15*exp(-x*x/.008-(y-11.121)**2/.078));
      if(Y||R)c.lerp(rgb(deep?'#5e231a':'#ab664e'),.44*exp(-x*x/.0016-(y-9.348)**2/.006));
    }
    c.lerp(rgb('#fffbef'),shine*.7);
    if(z>.11&&y>11.32)c.lerp(rgb('#bf6762'),.094*exp(-((y-11.647-.088*abs(x))**2)/.005));
  };
  piece(g,'Sculpt • torso',grid(96,98,(u,v)=>torso(6.99+5.98*v,TAU*(u-.5))),skin,'skin',shade);
  const neckline=a=>{
    let k=abs(a),f=cos(a);
    if(B)return 11.305+.966*pow(abs(f),3.7);
    if(Y)return 11.047+.313*clamp(k/.981)**2+.13*clamp(-f);
    return 10.852+.366*sin(clamp(k/.87)*PI*.779)-.35*clamp((k-.721)/1.07);
  };
  const lower=a=>R?9.697+.084*cos(2*a):Y?9.78+.038*sin(4*a):B?7.0+1.385*pow(abs(sin(a)),1.18):8.91+.036*clamp(cos(a));
  function garment(a,v,offset=.048){
    let y=neckline(a)*v+lower(a)*(1-v);
    let wave=(Y?.033:R?.008:.004)*sin(y*16+1.8*sin(a*3))*exp(-((y-10.06)**2)/.098);
    return torso(y,a,offset+wave);
  }
  piece(g,B?'Midnight suit':Y?'Rib crop top':'Sweetheart bodice',grid(96,46,(u,v)=>garment(TAU*(u-.5),v)),cloth,Y?'satin':'leather',(c,x,y,z,u,v)=>{
    c.multiplyScalar(.71+.29*clamp((y-10.086)*1.71)+.14*clamp((9.91-y)*1.5));
    if(N&&abs(x)>.71&&z>0&&y<10.36)c.lerp(rgb(outfit),.78*clamp((10.36-y)*4)*clamp((abs(x)-.71)*6));
    if(z>.5&&y>10)c.lerp(rgb('#ffdfef'),.086*exp(-((abs(x)-.573)**2)/.029-(y-11.047)**2/.013));
  });
  const sequence=(n,fn)=>Array.from({length:n},(_,i)=>fn(i/(n-1)));
  for(const v of [0,1]){
    strand(g,trim,sequence(97,t=>garment((t-.5)*TAU,v,.057)),M?.025:.014,false,M||N?'metal':'satin','Hem',2);
  }
  for(const a of sides){
    if(Y||R||M){
      let ps=Y?[[.692,11.128,1.134],[.733,11.238,1.064],[.744,11.297,.984],[.75,11.54,.583],[.798,11.896,.19],[.806,11.981,-.061],[.81,11.847,-.337],[.757,11.542,-.462],[.741,11.337,-.52]]:
        [[.92,11.076,.893],[.841,11.349,.803],[.746,11.521,.613],[.536,11.863,.346],[.291,12.213,.232]];
      if(Y){
        const path=new T.CatmullRomCurve3(ps.map(vec));
        piece(g,'Linen strap',grid(8,28,(u,v)=>{
          const p=path.getPoint(v);return [(p.x+(u-.5)*.251)*a,p.y+.019*sin(u*PI),p.z+.021*sin(u*PI)+(.5-u)*.165*clamp((11.6-p.y)*4)];
        },false),'#fffbff','flat');
      }else strand(g,cloth,ps.map(([x,y,z])=>[a*x,y,z]),M?.069:.035,false,'satin');
    }
    if(!Y&&!B){
      for(const b of [.53,.927]){
        const curve=sequence(35,t=>garment(a*(b-.067*sin(t*PI)),t,.062));
        strand(g,b>.82?mult(cloth,.4):trim,curve,M?.018:.015,false,M?'metal':'satin','Boning',2);
      }
    }
    if(M){
      for(let j=0;j<3;j++){
        const scroll=sequence(21,t=>{
          const b=.168+j*.226+.167*sin(4.39*t);
          return garment(a*b,.853+.113*t-.058*cos(4.39*t),.079);
        });
        strand(g,metal,scroll,.014,false,'metal','Embroidery',2);
      }
    }
    if(B){
      let seam=[[.248,12.22,.304],[.413,11.938,.339],[.641,11.734,.442],[.831,11.573,.564],[1.013,11.356,.616]];
      strand(g,trim,seam.map(([x,y,z])=>[x*a,y,z]),.021,false,'satin');
      for(const t of [.404,.487]){
        const p=garment(a*t,.026,.097);bead(g,metal,...p,.052,.065,.033);
      }
    }
  }
  if(N||R){
    strand(g,metal,sequence(36,t=>garment(0,t,.068)),.021,false,'metal','Zip');
    let p=garment(0,.965,.102);
    bezel(g,metal,...p,.039,.096,6);
    for(let i=0;i<14;i++){
      let p=garment(0,.955*i/14,.083);bead(g,metal,...p,.039,.012,.008);
    }
  }
  if(M){
    for(let k=0;k<3;k++){
      let p=garment(0,.901-k*.218,.118);gem(g,metal,...p,.093,.162,.065);
      gem(g,'#007950',p[0],p[1],p[2]+.057,.06,.113,.048);
    }
  }
  if(!Y){
    loft(g,'Collar',[[12.077,.419,.377,-.04],[12.132,.398,.366,-.024],[12.254,.36,.359,0],[12.282,.361,.357,0]],M||B?outfit:black,'satin');
    if(B){
      for(const a of sides)bead(g,metal,.214*a,12.176,.298,.05,.058,.032);
    }else{
      strand(g,metal,[[0,12.17,.348],[0,12.015,.389],[0,11.931,.478],[0,R?11.747:11.931,R?.684:.491]],.013,false,'metal');
      if(N)bezel(g,metal,0,11.91,.491,.133,.123,6,.026,.5236);
      if(R){gem(g,metal,0,11.734,.684,.063,.193);gem(g,metal,0,11.734,.685,.152,.04)}
      if(M){
        bezel(g,metal,0,12.135,.391,.099,.156,4,.015);gem(g,'#08a783',0,12.138,.389,.072,.118);
        tress(g,metal,[[-.04,12,.404,.002],[-.13,11.846,.497,.041],[-.086,11.741,.544,.056],[.065,11.692,.573,.037],[.16,11.776,.531,.002]],.76,[0,0,1],'metal');
      }
    }
  }
  if(R&&s.accessory!==false){
    strand(g,ink,sequence(30,t=>[.688*sin(TAU*t),11.831-.218*cos(TAU*t),.581*cos(TAU*t)-.19]),.085,true,'satin','Headphones');
    for(let a of sides){
      const ear=group(g,'Headphone',a*.653,11.858,.427);ear.rotation.y=.77*a;ear.rotation.z=-.34*a;
      for(const [x,r,w,c] of [[-.086,.341,.146,ink],[.036,.35,.103,'#4e3154'],[.129,.319,.05,black],[.187,.262,.015,pink],[.204,.218,.048,'#40203e']])
        bead(ear,c,a*x,0,0,w,r,r*.94,'satin');
    }
  }
  if(R){
    for(let a of sides){
      const pad=group(g,'Ear cup emblem',a*.785,11.845,.623);
      pad.rotation.y=a*.406;gem(pad,pink,0,0,.0,.074,.133,.019);
      gem(pad,pink,0,0,.001,.137,.04,.021);
    }
  }
  if(M){
    let braid=group(g,'Over-shoulder braid');
    for(let i=0;i<3;i++){
      tress(braid,[s.hair,mult(s.hair,.86),mult(s.hair,1.09)][i],
        sequence(29,t=>{
          let a=t*TAU*2.35+i*TAU/3;
          return [-.898+.127*sin(a)+.11*sin(t*TAU),12.91-2.807*t,.411+.973*sin(t*1.59)+.103*cos(a),.173-.046*t];
        }),.85);
    }
    tress(braid,s.hair,[[-.90,10.079,1.36,.127],[-.808,9.842,1.248,.206],[-.857,9.445,1.121,.167],[-1.011,9.16,1.06,.105],[-.849,8.94,.935,.002]],.71);
    for(let a of sides)bead(braid,outfit,-.893+a*.161,10.064,1.436,.188,.104,.074,'satin').rotation.z=a*.4;
    gem(braid,metal,-.89,10.067,1.528,.065,.112);
  }
}
function skirt(g,s){
  let {style,metal,outfit}=s;
  const M=style==='fantasy',N=style==='classic',R=style==='casual',Y=style==='summer';
  if(style==='battle')return;
  const c=Y||M?outfit:N?'#342939':'#42243f',d=M||N?metal:Y?'#8969ae':'#fb4597';
  const waist=Y?9.009:R?9.224:8.999, ripples=N?0:M?11:16;
  const length=(N?2.54:R?2.505:Y?2.723:2.446);
  function drape(a,t,offset=0){
    const l=length+(M?3.11*(1-cos(a)):.093*sin(3*a+.3))+.044*cos(ripples*a);
    const f=t*l;
    const w=1.002+.424*(1-exp(-f*1.72))+(N?.061:.63)*pow(t,1.47)+(M?.54*(1-cos(a))*t:0);
    const h=.68+.414*(1-exp(-f*1.49))+(N?.053:.55)*t*t+(M?.39*(1-cos(a))*t:0);
    const p=(.081*sin(ripples*a)+.035*sin(2*ripples*a))*(.12+t)+offset;
    return [(w+p)*sin(a),waist-l*t,(h+p)*cos(a)-.023];
  }
  piece(g,'Skirt',grid(N?56:160,36,(u,v)=>drape((u-.5)*TAU,1-v)),c,'satin',(q,x,y,z,u,v)=>{
    q.multiplyScalar(.86+.14*cos((u-.5)*ripples*TAU));
    if(N&&x<-.65&&z>0)q.multiplyScalar(.65);
  });
  for(const t of [.947,.994]){
    strand(g,d,Array.from({length:151},(_,i)=>drape((i/150-.5)*TAU,t,.01)),t>.98?.032:.014,false,M||N?'metal':'satin','Braid',2);
  }
  if(N||R||M){
    loft(g,'Belt',[[waist-.235,1.201,.849],[waist-.204,1.198,.847],[waist+.032,1.042,.741],[waist+.057,1.02,.704]],M?outfit:ink,'leather');
    if(!M)strand(g,metal,[[-.211,waist+.031,.788],[.219,waist+.031,.788],[.216,waist-.197,.868],[-.214,waist-.197,.868]],.026,true,'metal');
    else{gem(g,metal,0,waist-.086,.817,.153,.249);gem(g,'#00855a',0,waist-.086,.853,.11,.155)}
    for(let a of sides){
      let p=Array.from({length:29},(_,i)=>drape(a*(.1+1.511*i/28),.096+.125*sin(PI*i/28),.054));
      strand(g,metal,p,.014,false,'metal','Chain',2);
      for(let j=1;j<28;j+=3)bead(g,metal,...p[j],.03);
    }
  }
  if(N)strand(g,metal,Array.from({length:18},(_,i)=>drape(.0,i/17,.013)),.014,false,'metal');
  if(M){
    // Scalloped underskirt and stitched hem.
    piece(g,'Lace',grid(236,5,(u,v)=>{
      const a=TAU*(u-.5),p=drape(a,.939+.074*(1-v),-.052);
      p[1]-=.063*(1-v)*pow(cos(27*a),2);
      return p;
    }),ivory,'satin',(q,x,y,z)=>{if(z<0)q.lerp(rgb('#eadbd2'),.82)});
    for(let i=-6;i<=6;i++){
      const a=i*.257;
      let p=drape(a,.915,.028);
      let accent=gem(g,metal,...p,.041,.092,.057);
      accent.rotation.y=a;
      for(let j of sides)strand(g,metal,Array.from({length:12},(_,k)=>{
        const h=k/11;
        return drape(a+j*.088*h,.919-.038*sin(h*PI)+.028*h,.031);
      }),.009,false,'metal','Vine',2);
    }
  }
  if(R){
    const chain=Array.from({length:41},(_,i)=>drape(.271+1.16*i/40,.106+.203*sin(PI*i/40),.081));
    strand(g,metal,chain,.021,false,'metal','Chain',2);
    bezel(g,metal,...chain[18],.099,.123,20,.02);
  }
  if(Y)loft(g,'Waistband',[[waist-.163,1.132,.795],[waist+.057,1.044,.718]],outfit);
}

function leg(g,s,a){
  const {style,skin,metal,outfit}=s,B=style==='battle',Y=style==='summer',N=style==='classic',R=style==='casual',M=style==='fantasy';
  const footX=a*((B?.863:N?.427:R?.82:M?.414:.65)+(a===1?.213:0))+(N?.209:R?-.302:M?-.18:-.075),footZ=a===1?-.28:.292;
  const hip=a*.627,knee=a*(B?.68:R?.536:.441)+(N?.14:R?-.176:M?-.155:.053),kz=footZ+.147;
  let sock=M?'#223633':R?'#382536':B?outfit:'#654849',boot=M?'#183531':Y?ivory:B?outfit:black;
  const g2=group(g,a>0?'Left leg':'Right leg');
  const r=[
    [.468,.196,.231,footZ,footX],[.927,.206,.224,footZ,footX],
    [1.32,.228,.255,footZ-.024,footX],[2.034,.299,.331,footZ-.046,footX*.63+knee*.37],
    [2.91,.413,.468,kz-.211,knee*.78+footX*.22],[3.47,.417,.412,kz-.111,knee],
    [3.887,.361,.376,kz,knee],[4.173,.37,.407,kz+.027,knee],[4.477,.402,.446,kz,knee],
    [5.401,.518,.581,kz*.74,knee*.52+.48*hip],[5.833,.565,.64,kz*.631,knee*.395+.605*hip],
    [6.417,.611,.681,kz*.51,knee*.162+.838*hip],
    [7.03,.659,.721,.006,hip],[7.518,.656,.741,-.063,hip],[7.897,.59,.614,-.041,hip],[8.119,.4,.452,0,hip],[8.278,.08,.105,0,hip]];
  const legShade=(q,x,y,z)=>{q.multiplyScalar(.64+.36*clamp((abs(x)-.098)/.42));if(y>5.95&&!B)q.multiplyScalar(1-.175*clamp((y-5.95)/.53))};
  loft(g2,'Leg',r,skin,'skin',null,legShade);
  const j=B?11:10;
  if(!Y){
    let st=r.slice(0,j+1).map(([y,x,z,c,k])=>[y,x+.016,z+.016,c,k]);
    loft(g2,'Stocking',st,sock,B?'leather':'satin');
    const [y,x,z,c,k]=st[j];
    const bands=R?[[.286,.161,'#eb3080'],[.141,.053,ink],[.049,-.03,'#ff4e9d']]:[[.207,.024,N?'#372332':B?'#21142d':metal],[.02,-.029,B?'#623775':M?metal:ink]];
    for(let [f,t,q] of bands)
      loft(g2,'Cuff',[[y-f,x+.009-.11*f,z+.012-.11*f,c,k],[y-t,x+.009,z+.012,c,k]],q,M?'metal':'satin');
    if(M){
      gem(g2,metal,k,y,c+z+.028,.098,.178,.043);gem(g2,'#039664',k,y,c+z+.06,.062,.117,.037);
    }
  }
  const foot=group(g2,'Shoe',footX,0,footZ);foot.rotation.y=a*(a>0?.52:.242);
  const sola=R?'#b758cf':Y?'#c3a381':ink;
  loft(foot,'Sole',[[.006,.275,.675,.314],[.048,.305,.721,.309],[R?.204:.105,.305,.718,.309]],sola,'leather');
  loft(foot,Y?'Foot':'Boot',[[.088,.30,.71,.308],[.17,.304,.706,.307],[.286,.289,.656,.281],[.384,.263,.479,.106],[.601,.242,.307,-.038],[.78,.233,.267,0],[1.013,.228,.256,0]],Y?skin:boot,Y?'skin':'leather');
  if(Y){
    loft(foot,'Sandal strap',[[.143,.314,.181,.772],[.26,.295,.176,.753],[.337,.234,.147,.692],[.359,.013,.081,.692]],ivory);
    loft(foot,'Ankle strap',[[.618,.252,.324,-.035],[.732,.249,.293,-.018]],ivory);
    bead(foot,metal,a*.245,.662,.043,.039,.065,.069);
  }else if(!B){
    loft(foot,'Shoe upper',[[.412,.275,.421,.092],[.745,.274,.297,-.016],[1.122,.284,.319,-.021],[1.245,.315,.347,-.026]],boot,'leather');
    loft(foot,'Shoe buckle',[[1.039,.306,.333,-.015],[1.146,.318,.355,-.016]],R?outfit:metal,R?'satin':'metal');
    if(R)for(let k=0;k<6;k++){
      let t=.477+.094*k;strand(foot,'#e0288b',[[-.161,t,.304],[0,t+.032,.362],[.168,t+.057,.306]],.018);
    }
    else{gem(foot,metal,0,1.103,.341,.11,.14);gem(foot,boot,0,1.103,.393,.065,.087)}
  }
}
function arm(parent,s,a){
  const {style,skin,metal,outfit}=s,B=style==='battle',Y=style==='summer',N=style==='classic',R=style==='casual',M=style==='fantasy';
  const g=group(parent,a<0?'Right shoulder':'Left shoulder',1.291*a,11.548,-.02);
  const e=group(g,'Elbow',0,-2.085,0),h=group(e,'Wrist',0,-1.944,0);
  loft(g,'Upper arm',[[-2.295,.045,.045],[-2.155,.251,.26],[-1.956,.264,.272],[-1.321,.29,.315],[-.743,.342,.36],[-.274,.367,.393],[.059,.341,.37],[.272,.223,.201],[.329,.008,.009]],skin,'skin');
  loft(e,'Forearm',[[-2.01,.138,.119],[-1.931,.162,.126],[-1.707,.173,.166],[-1.16,.22,.224],[-.522,.29,.303],[-.148,.284,.289],[.113,.22,.224],[.25,.011,.014]],skin,'skin');
  if(!B&&!Y){
    let fold=(p,b,t)=>{
      const w=.026*sin(7*b+4*t)+.019*sin(2*b+16*t);
      return [p[0]+sin(b)*w,p[1]+.052*sin(2*b+t*8),p[2]+cos(b)*w];
    };
    loft(g,'Sleeve',[[-2.376,.189,.244],[-2.168,.418,.431],[-1.902,.507,.521],[-1.598,.449,.454],[-1.338,.502,.507],[-1.081,.455,.493],[-.867,.426,.435],[-.748,.451,.48]],outfit,'satin',fold);
    loft(g,'Turned cuff',[[-1.211,.531,.563],[-1.15,.569,.584],[-.774,.496,.516],[-.65,.402,.425],[-.651,.345,.359]],N?outfit:R?'#ce2877':mult(outfit,.86),'satin');
    loft(g,'Edge',[[-1.206,.584,.595],[-1.074,.566,.586]],M?metal:ink,M?'metal':'satin');
    bead(g,metal,0,-1.145,.596,.07,.07,.025);
    if(M)gem(g,'#0e8859',0,-1.177,.631,.092,.14);
    loft(e,'Oversleeve',[[-1.66,M?.604:.263,M?.622:.273],[-1.409,M?.613:.399,M?.59:.398],[-1.175,.467,.485],[-.721,.466,.471],[-.38,.503,.532],[0,.431,.44],[.171,.328,.318]],outfit,'satin',fold);
    loft(e,'Welt',[[-1.792,M?.644:.328,M?.651:.348],[-1.478,M?.65:.418,M?.664:.441]],M?metal:N?black:mult(outfit,.59),M?'metal':'satin');
    if(M)loft(e,'Lining',[[-1.719,.652,.635],[-1.697,.195,.205]],ivory);
  }else if(B){
    loft(e,'Gauntlet',[[-1.987,.186,.153],[-1.889,.192,.172],[-1.162,.258,.278],[-.704,.309,.334],[-.199,.329,.33],[-.168,.281,.28]],outfit,'leather');
    loft(e,'Binding',[[-.351,.337,.342],[-.228,.341,.346]],mult(outfit,.613));
  }
  if(!B&&!Y)bead(e,outfit,0,-.013,0,.453,.464,.463,'satin','Elbow cap');
  if(B){
    for(const y of [-1.813,-1.691,-.53])loft(e,'Carbon seam',[[y-.047,y< -1.6?.224:.331,y< -1.6?.211:.353],[y,y< -1.6?.225:.331,y< -1.6?.215:.358]],'#603675');
  }
  if(R){
    for(const d of [1,-1])strand(g,'#f14387',[[d*.273,-1.215,.39],[d*.231,-1.462,.439],[d*.203,-1.736,.452],[d*.154,-2,.457]],.026,false,'satin');
    bead(e,'#f43f8f',0,-1.647,.399,.054,.072,.022);
  }
  if(N){
    bead(e,metal,0,-1.615,.419,.068,.071,.029);
    bead(e,ink,0,-1.613,.445,.038,.036,.014);
  }
  if(M)for(let k=0;k<8;k++){
    const t=TAU*k/8,cut=gem(e,metal,.59*sin(t),-1.397,.59*cos(t),.037,.119,.047);
    cut.rotation.y=t;
  }
  const gloved=R;
  loft(h,'Palm',[[-.592,.146,.069],[-.483,.219,.101],[-.271,.215,.132],[-.098,.177,.118],[.082,.16,.126]],gloved?black:skin,gloved?'satin':'skin',null,null,24);
  let joints=[];
  for(let j=0;j<4;j++){
    const length=[.47,.519,.473,.367][j],rx=[.057,.059,.054,.047][j];
    const knuckle=group(h,'Metacarpal '+j,(j-1.5)*a*.105,-.485,.005);
    const tip=group(knuckle,'Finger '+j,0,-length*.49,0);
    for(const node of [knuckle,tip]){
      const r=node===tip?.89*rx:rx;
      loft(node,'Digit',[[-.553*length,.01,.01],[-.512*length,r*.84,r*.84],[-.235*length,r,r],[0,r,r],[.035,.028,.028]],skin,'skin',null,null,10,7);
    }
    if(gloved)loft(knuckle,'Half glove',[[-.14,rx*1.065,rx*1.11],[.061,rx*1.06,rx*1.07]],black,'satin',null,null,10,3);
    bead(tip,gloved?'#fd6098':s.deep?'#dca398':'#ffb1a7',0,-length*.369,.845*rx,.034,.057,.015,'satin','Nail');
    joints.push([knuckle,tip]);
  }
  const thumb=group(h,'Thumb',-a*.158,-.216,-.038);
  thumb.rotation.z=-a*.636;thumb.rotation.x=.417;
  loft(thumb,'Digit',[[-.427,.02,.02],[-.373,.069,.061],[-.197,.084,.085],[-.066,.093,.096],[.081,.026,.031]],skin,'skin',null,null,12);
  return function pose(t,action,w){
    const waving=action==='wave'&&a<0,point=action==='point'&&a>0,joy=action==='joy',think=action==='think'&&a<0,shy=action==='shy'&&a<0;
    const raised=waving||point||joy||think||shy,close=think||shy;
    const idle=.162+.025*(1+a)+.014*sin(1.603*t+a)+(a<0&&R?.165:a>0&&R?.054:a<0&&Y?.066:0);
    let z=idle+((waving?.599:point?.511:joy?.47:close?-.05:idle)-idle)*w;
    g.rotation.order='ZXY';g.rotation.z=a*z;g.rotation.x=(a<0?-.069:-.143)-(close?.795:raised?.47:0)*w;
    const flex=waving?2.747:point?2.429:joy?2.538:close?2.58:.21;
    e.rotation.order='YXZ';
    const bend=a>0?(N?.554:R?.39:M?.35:Y?.339:.318):R?.517:.259;
    const restRoll=a>0?(N?-1.25:R?.522:M?-.39:Y?-.43:-1.038):R?-.341:-.148;
    const f=raised?w:0;
    e.rotation.y=a*(restRoll*(1-f)+(close?-.874:point?.737:.447)*f);
    e.rotation.x=-bend-(flex-bend)*f;
    if(raised){
      // Inverse local rotation keeps palm facing the viewer as elbow flexes.
      const q=new T.Quaternion().copy(g.quaternion).multiply(e.quaternion).invert();
      const rot=new T.Euler(close?.195:0,close?.087*a:waving?0:1.04*a,PI+(waving?.27*sin(t*12):point?-.703:close?-.239:joy?-.166*a:0),'ZYX');
      q.multiply(new T.Quaternion().setFromEuler(rot));
      h.rotation.set(.05,a*.968,-a*.111);h.quaternion.slerp(q,w);
    }else h.rotation.set(.05,a*.968,-a*.111);
    for(let i=0;i<4;i++){
      const [k,f]=joints[i];
      const curl=(joy||((point||think)&&i>0))?1.4:waving?.019:.234;
      k.rotation.z=a*(i-1.5)*(.064+(waving?.135*w:0));
      k.rotation.x=.169+(curl-.169)*w;f.rotation.x=k.rotation.x*.919;
    }
  };
}
export function createModel(settings={}){
  const id=settings.id||'nika',deep=id==='yoruichi'||id==='storm';
  const s={id,deep,skin:deep?'#b97150':id==='mira'?'#ffdfce':'#ffdac7',metal:id==='rin'||id==='storm'?'#d5c9e8':id==='nika'?'#df995a':'#edb75c',...palettes[id],...settings};
  const root=group(null,id);
  const upper=group(root,'Upper body',0,9.043,0),chest=group(upper,'Torso',0,-9.043);
  const head=group(chest,'Head',0,13.418,.062);
  const paint=features(head,s),pony=coiffure(head,s);
  body(chest,s);skirt(root,s);
  const arms=sides.map(a=>arm(chest,s,a));
  for(let a of sides)leg(root,s,a);
  function update(t,{action='idle',progress=0,look=0,vertical=0,bond=0,skipFace=false}={}){
    const ease=x=>.5-.5*cos(PI*clamp(x));
    const w=action==='idle'?0:ease(progress*4)*ease((1-progress)*4);
    const joy=action==='joy'?w:0,shy=action==='shy'?w:0,think=action==='think'?w:0,wave=action==='wave'?w:0,talk=action==='talk'?w:0,point=action==='point'?w:0;
    const phase=t%4.36, blink=clamp(1-abs(phase-3.66)/.119);
    const wink=wave*ease((progress-.48)*11)*ease((.724-progress)*10);
    head.rotation.set(.038+shy*.191+talk*sin(11*t)*.042+vertical*.075-think*.125,look*.146+sin(t*.589)*.034+shy*.176+point*.24-think*.204,(id==='rin'?-.112:id==='mira'?.106:deep?-.066:.069)+.024*sin(t*.915)-.137*wave+.117*think-.14*shy);
    upper.rotation.y=(id==='rin'?-.077:id==='mira'?.107:.035)+.046*sin(t*.825)+point*.149;
    upper.rotation.z=(id==='rin'?-.041:id==='mira'?.034:deep?.023:-.017)+.013*sin(t*1.276)-wave*.079+.078*shy+.036*joy*sin(7*t);
    upper.position.y=9.043+.018*sin(t*2.236)+joy*.125*(.5+.5*sin(9*t));
    if(pony) {pony.rotation.z=.033*sin(t*1.526)+.066*joy*sin(6.7*t);pony.rotation.x=.026*sin(t*1.21)}
    const mouth=talk*(.437+.201*sin(18.449*t)+.148*cos(25.921*t))+joy*.791+wave*.314+point*.137;
    if (!skipFace) paint.draw(Math.max(blink,.992*joy,.957*shy),look-.515*think+.489*point,vertical-.7*think+shy*.347,clamp((id==='rin'?.508:.37)+.195*bond+joy+.456*wave+.173*shy-.52*think),mouth,think+.526*wave+.91*joy,clamp(bond*.41+shy+.38*joy),wink);
    for(const pose of arms)pose(t,action,w);
  }
  update(0);
  function dispose(){
    root.traverse(o=>{o.geometry?.dispose();o.material?.dispose()});paint.tex.dispose();root.removeFromParent();
  }
  return {root,update,dispose};
}
