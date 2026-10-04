import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync,writeFileSync,mkdirSync,unlinkSync} from 'node:fs';
import {pathToFileURL,fileURLToPath} from 'node:url';
import path from 'node:path';
import ts from 'typescript';
import {JSDOM} from 'jsdom';
import {CumulativeCamera} from './cumulativeCamera.ts';
import {normalizeTouchSettings,defaultTouchSettings,defaultButtonPosition} from './touchProfile.ts';

test('cumulative camera totals survive lost packets and preserve fractional movements',()=>{
 const c=new CumulativeCamera(); c.add(.3,.1);c.add(.3,.1);c.add(.3,.1);
 assert.deepEqual(c.snapshot(),{type:'camera',epoch:0,total_x:1,total_y:0});
 c.add(30,-4);assert.equal(c.snapshot().total_x,31);
 c.reset();c.add(2,3);assert.deepEqual(c.snapshot(),{type:'camera',epoch:1,total_x:2,total_y:3});
 c.add(NaN,4);assert.equal(c.snapshot().total_y,3);
});

test('legacy layouts migrate without discarding custom buttons and invalid settings are bounded',()=>{
 const s=normalizeTouchSettings('RE9',{layout:{leftShoulder:{x:30,y:20}},aimSensitivity:99,deadZone:-1,
   buttonPositions:{RT:{x:70,y:50}},customButtons:[{id:'reload',label:'Reload',action:'KeyR',position:{x:25,y:30},behavior:'toggle',size:120}]});
 assert.deepEqual(defaultButtonPosition('LT',s.layout),{x:30,y:20});
 assert.deepEqual(s.buttonPositions.RT,{x:70,y:50});assert.equal(s.aimSensitivity,2);assert.equal(s.deadZone,.05);
 assert.equal(s.customButtons[0].behavior,'toggle');assert.equal(s.customButtons[0].size,120);
});

test('real touch component supports simultaneous move, aim, fire-drag, ownership and independent placement',async()=>{
 const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'https://p2playr.test'});
 globalThis.window=dom.window;globalThis.document=dom.window.document;
 globalThis.HTMLElement=dom.window.HTMLElement;globalThis.Element=dom.window.Element;
 globalThis.localStorage=dom.window.localStorage;globalThis.IS_REACT_ACT_ENVIRONMENT=true;
 Object.defineProperty(globalThis,'navigator',{value:dom.window.navigator,configurable:true});
 const captures=new WeakMap();
 dom.window.HTMLElement.prototype.setPointerCapture=function(id){let s=captures.get(this);if(!s)captures.set(this,s=new Set());s.add(id);};
 dom.window.HTMLElement.prototype.hasPointerCapture=function(id){return captures.get(this)?.has(id)??false;};
 dom.window.HTMLElement.prototype.releasePointerCapture=function(id){captures.get(this)?.delete(id);};
 dom.window.HTMLElement.prototype.getBoundingClientRect=function(){return this.classList.contains('joystick')?{left:0,top:0,width:100,height:100}:{left:0,top:0,width:800,height:450};};
 const saved=defaultTouchSettings('RE9');saved.aimBehavior='toggle';
 saved.customButtons=[{id:'reload',label:'Reload',action:'KeyR',position:{x:40,y:40},behavior:'hold'}];
 localStorage.setItem('nextrohub:touch-controls:v5:re9',JSON.stringify(saved));
 const React=await import('react');const {createRoot}=await import('react-dom/client');
 const component=fileURLToPath(new URL('../components/VirtualGamepad.tsx',import.meta.url));
 const cache=path.resolve(path.dirname(component),'../../node_modules/.cache');mkdirSync(cache,{recursive:true});
 const generated=path.join(cache,`touch-combat-${process.pid}.mjs`);
 let source=ts.transpileModule(readFileSync(component,'utf8'),{compilerOptions:{jsx:ts.JsxEmit.ReactJSX,target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ES2022}}).outputText;
 source=source.replaceAll('"@/lib/input"',JSON.stringify(new URL('./input.ts',import.meta.url).href)).replaceAll('"@/lib/touchProfile"',JSON.stringify(new URL('./touchProfile.ts',import.meta.url).href));
 writeFileSync(generated,source);
 let root;
 try {
  const {VirtualGamepad}=await import(pathToFileURL(generated).href);
  const messages=[];const host=new (await import('./input.ts')).InputArbiter();let hostMessages=[];
  const send=m=>{messages.push(m);hostMessages.push(...host.apply('touch',m));};
  root=createRoot(document.querySelector('#root'));
  await React.act(async()=>root.render(React.createElement(VirtualGamepad,{send,show:true,onToggle(){},gameTitle:'RE9',tapAction:'MouseLeft',onTapActionChange(){},fit:'contain',onFitChange(){}})));
  const byLabel=label=>document.querySelector(`[aria-label="${label}"]`);
  const pointer=async(el,type,id,x,y)=>{assert.ok(el);const event=new dom.window.MouseEvent(type,{bubbles:true,cancelable:true,clientX:x,clientY:y});Object.defineProperties(event,{pointerId:{value:id},pointerType:{value:'touch'}});await React.act(async()=>el.dispatchEvent(event));};
  const left=byLabel('Left stick'),fire=byLabel('RT'),aim=byLabel('LT');
  await pointer(left,'pointerdown',1,50,50);await pointer(left,'pointermove',1,80,15);
  assert.ok(hostMessages.some(m=>m.type==='key'&&m.code==='KeyW'&&m.down));
  assert.ok(hostMessages.some(m=>m.type==='key'&&m.code==='KeyD'&&m.down));
  await pointer(aim,'pointerdown',2,100,100);await pointer(aim,'pointerup',2,100,100);await pointer(aim,'lostpointercapture',2,100,100);
  assert.equal(host.mouseButtons,2,'aim stays toggled after finger-up');
  await pointer(fire,'pointerdown',3,700,100);assert.equal(host.mouseButtons,3);
  await pointer(fire,'pointermove',3,705,102);
  const look=messages.filter(m=>m.type==='pointer').at(-1);assert.ok(look.dx>0);assert.ok(look.dy>0);
  assert.equal(host.mouseButtons,3,'looking cannot release aim/fire');
  await pointer(fire,'pointerdown',4,700,100);await pointer(fire,'pointerup',3,705,102);
  assert.equal(host.mouseButtons,3,'one finger cannot release another finger on the same control');
  await pointer(fire,'pointercancel',4,700,100);assert.equal(host.mouseButtons,2);
  await pointer(left,'pointercancel',1,80,15);
  assert.ok(hostMessages.some(m=>m.type==='key'&&m.code==='KeyW'&&!m.down));
  await React.act(async()=>window.dispatchEvent(new dom.window.Event('blur')));assert.equal(host.mouseButtons,0);
  const settingsButton=byLabel('Touch control settings');await React.act(async()=>settingsButton.click());
  assert.equal(document.body.textContent.includes('Extra controls'),false);
  const move=[...document.querySelectorAll('button')].find(el=>el.textContent==='Move buttons');await React.act(async()=>move.click());
  const rt=document.querySelector('[data-control="RT"]'),lt=document.querySelector('[data-control="LT"]');const before=lt.style.left;
  await pointer(rt,'pointerdown',7,400,225);await pointer(rt,'pointermove',7,560,270);await pointer(rt,'pointerup',7,560,270);
  assert.equal(rt.style.left,'70%');assert.equal(lt.style.left,before);
  const persisted=JSON.parse(localStorage.getItem('nextrohub:touch-controls:v5:re9'));assert.deepEqual(persisted.buttonPositions.RT,{x:70,y:60});
  assert.ok(document.querySelector('[data-custom-button="reload"]'),'custom buttons remain');
  const done=[...document.querySelectorAll('button')].find(el=>el.textContent==='Done');await React.act(async()=>done.click());
  await React.act(async()=>byLabel('Touch control settings').click());
  const input=byLabel('New custom button label');input.focus();
  const setter=Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype,'value').set;
  await React.act(async()=>{setter.call(input,'Dodge');input.dispatchEvent(new dom.window.Event('input',{bubbles:true}));});
  const add=[...document.querySelectorAll('button')].find(el=>el.textContent==='Add button');await React.act(async()=>add.click());
  assert.notEqual(document.activeElement,input,'adding a control dismisses the phone keyboard');
  assert.ok(document.querySelector('.pad-position-banner'),'new control goes straight into placement mode');
  assert.equal(document.querySelectorAll('[data-custom-button]').length,2);
  const newDone=[...document.querySelectorAll('button')].find(el=>el.textContent==='Done');await React.act(async()=>newDone.click());
  await pointer(fire,'pointerdown',8,700,100);await pointer(fire,'pointermove',8,710,100);await pointer(fire,'pointerup',8,710,100);
  assert.equal(host.mouseButtons,0,'controls remain usable after custom-button editing');
 } finally {if(root)await React.act(async()=>root.unmount());unlinkSync(generated);dom.window.close();delete globalThis.IS_REACT_ACT_ENVIRONMENT;}
});
