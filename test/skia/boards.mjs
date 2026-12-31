// The same 40 phone boards as the preview study. The embedded PNG is made in Penpot.
import assert from 'node:assert/strict';
import { Plugin } from '../write/fixture.ts';
import { HeadlessAdapter } from '../../src/headless-adapter.ts';

export async function populate(file, config) {
  const adapter = new HeadlessAdapter(config);
  const plugin = new Plugin(adapter, file);
  try {
    await plugin.open();
    const stamp = await plugin.run(`
    const b=penpot.createBoard(); b.resize(144,72); b.x=-600; b.y=-100; b.fills=[{fillColor:'#325dde',fillOpacity:1}];
    for(let i=0;i<7;i++){ const r=penpot.createEllipse(); r.resize(36,36); r.x=b.x+i*20; r.y=b.y+12+9*Math.sin(i); r.fills=[{fillColor:i%2?'#59dfd1':'#ffd266',fillOpacity:0.85}]; b.appendChild(r); }
    return b.id;`);
    const pic = (await adapter.exportShape(file.target, { shapeId: stamp, format: 'png' })).content.find(
      (v) => v.type === 'image'
    );
    const bytes = Buffer.from(pic.data, 'base64');
    const ids = await plugin.run(`
    const media=await penpot.uploadMediaData('fixture',new Uint8Array([${bytes.join(',')}]),'image/png');
    penpot.currentPage.getShapeById('${stamp}').remove();
    const ids=[];
    const fill=(fillColor,fillOpacity=1)=>[{fillColor,fillOpacity}];
    for(let i=0;i<40;i++){
      const b=penpot.createBoard();b.name='Preview '+(i+1);b.resize(390,844);b.x=i%5*480;b.y=Math.floor(i/5)*960;
      b.fills=i%5===2?[]:fill(i%2?'#eef3fb':'#f7f6ee');ids.push(b.id);
      function at(s,x,y){s.x=b.x+x;s.y=b.y+y;b.appendChild(s);return s;}
      function box(x,y,w,h,c,r=0,alpha=1){const s=penpot.createRectangle();s.resize(w,h);s.fills=fill(c,alpha);if(r)s.borderRadius=r;return at(s,x,y);}
      function text(str,x,y,size){const t=penpot.createText(str);t.fontSize=String(size);t.fills=fill('#253543');return at(t,x,y);}
      const accent=['#00a99d','#6589ef','#e48e32','#5b5896','#cd4a5b'][i%5];
      box(24,22,38,5,accent,2);
      text('設計預覽  Preview '+(i+1),24,42,26);
      text('週五  09:30 ·  Taipei',24,84,15);
      const hero=box(24,128,342,171,accent,14);
      if(i%5===1||i%5===4)hero.fills=[{fillImage:media,fillOpacity:1}];
      else {box(44,150,125+(i%10)*10,20,'#ffffff',8,0.7);box(44,218,250-(i%10)*8,48,'#ffffff',10,0.5);}
      for(let j=0;j<4;j++){
        const y=328+104*j;
        box(24,y,342,88,'#ffffff',12,0.95);
        const e=penpot.createEllipse();e.resize(40,40);e.fills=fill(accent,0.8);at(e,40,y+24);
        text(['早晨會議','Design review','確認圖片','備份資料'][j],98,y+16,18);
        box(98,y+52,94+(i+j)%5*25,7,accent,3,0.32);
      }
      box(24,774,342,48,accent,24);
      text('繼續  Next',144,786,17);
    }
    return ids;`);

    const page = await file.read();
    assert.equal(ids.length, 40);
    assert.equal(Object.keys(page.objects).length, 969);
    return ids;
  } finally {
    await adapter.close(true);
  }
}

// Exercise eight additional paths in the same file, five boards each.
// Read back the applied properties to reject unsupported Plugin versions.
export function effects(ids) {
  return `
 const boards=${JSON.stringify(ids)};
 const results=[]
 for (const [i,id] of boards.entries()){
  const b=penpot.currentPage.getShapeById(id)
  const r=penpot.createRectangle()
  r.resize(184.25,96.625); r.x=b.x+70.125+(i%4)*12; r.y=b.y+210.875;
  r.borderRadius=14
  r.fills=[{fillColor:'#ea4f13',fillOpacity:0.65}]
  b.appendChild(r)
  const type=i%8
  let ok=false
  try{
    if(type===0){
      r.rotation=17.5; ok=Math.abs(r.rotation-17.5)<0.01
    }else if(type===1){
      r.shadows=[{style:'drop-shadow',offsetX:10,offsetY:12,blur:14,spread:4,color:{color:'#152488',opacity:0.65},hidden:false}]
      ok=r.shadows?.[0]?.blur===14
    }else if(type===2){
      r.blendMode='multiply';ok=r.blendMode==='multiply'
    }else if(type===3){
      r.blur={type:'layer-blur',value:8,hidden:false};ok=r.blur?.value===8
    }else if(type===4){
      r.fills=[{fillOpacity:0.88,fillColorGradient:{type:'linear',startX:0,startY:0,endX:1,endY:1,width:1,
                 stops:[{color:'#ff7e00',opacity:1,offset:0},{color:'#7711ee',opacity:0.4,offset:1}]}}]
      ok=r.fills[0]?.fillColorGradient?.type==='linear'
    }else if(type===5){
      b.clipContent=true;r.x=b.x-49.75;r.y=b.y+788; r.rotation=25;ok=b.clipContent===true
    }else if(type===6){
      r.strokes=[{strokeColor:'#121eca',strokeOpacity:1,strokeWidth:7,strokeAlignment:'center',strokeStyle:'dashed'}]
      ok=r.strokes[0]?.strokeWidth===7
    }else{
      const frame=penpot.createBoard();frame.resize(107,81);frame.x=b.x+128;frame.y=b.y+227;frame.clipContent=true
      b.appendChild(frame);frame.appendChild(r);ok=frame.children.length===1&&frame.clipContent
    }
    results.push(ok?'OK':('no:'+type))
  }catch(e){results.push(String(e).slice(0,80))}
 }
 return results;`;
}
