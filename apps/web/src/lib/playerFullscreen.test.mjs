import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import ts from 'typescript';
const source=ts.transpileModule(readFileSync(new URL('./playerFullscreen.ts',import.meta.url),'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ES2022}}).outputText;
const {togglePlayerFullscreen}=await import('data:text/javascript;base64,'+Buffer.from(source).toString('base64'));
test('fullscreen targets the entire player and toggles out',async()=>{
 let calls=0, exits=0;const element={requestFullscreen(){assert.equal(this,element);calls++;}};
 assert.equal(await togglePlayerFullscreen(element,{},false),'native');assert.equal(calls,1);
 assert.equal(await togglePlayerFullscreen(element,{fullscreenElement:element,exitFullscreen(){exits++;}},true),'off');assert.equal(exits,1);
});
test('unsupported or rejected mobile fullscreen still expands and can be exited',async()=>{
 assert.equal(await togglePlayerFullscreen({}, {},false),'expanded');
 assert.equal(await togglePlayerFullscreen({requestFullscreen:async()=>{throw Error('Not supported');}}, {},false),'expanded');
 assert.equal(await togglePlayerFullscreen({}, {},true),'off');
});
test('prefixed container API works without taking over the video controls',async()=>{
 let called=false;const el={webkitRequestFullscreen(){called=true;}};
 assert.equal(await togglePlayerFullscreen(el,{},false),'native');assert.equal(called,true);
});
