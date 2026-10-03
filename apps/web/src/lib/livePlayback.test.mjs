import test from 'node:test';import assert from 'node:assert/strict';import {readFileSync} from 'node:fs';import ts from 'typescript';
const source=ts.transpileModule(readFileSync(new URL('./livePlayback.ts',import.meta.url),'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ES2022}}).outputText;
const {relayPlaybackPlan,recoverRelayPlayback,receiverBufferTarget}=await import('data:text/javascript;base64,'+Buffer.from(source).toString('base64'));
test('receiver delay stays low on clean links and bounded on jittery links',()=>{
 assert.equal(receiverBufferTarget(0,0),20);assert.equal(receiverBufferTarget(30,8),65);
 assert.equal(receiverBufferTarget(200,20),100);assert.equal(receiverBufferTarget(NaN,0),20);
});
test('relay recovery seeks into newest complete range, never a timestamp gap',()=>{
 const r=relayPlaybackPlan(1,[{start:0,end:2},{start:5,end:5.2}],false,false);assert.equal(r.seek,5.11);
 assert.equal(relayPlaybackPlan(2,[{start:5,end:5.05}],false,false).seek,5);
});
test('small backlog uses bounded catchup and no repeated seek',()=>{
 assert.deepEqual(relayPlaybackPlan(1,[{start:0,end:1.25}],false,false),{rate:1.08});
 assert.deepEqual(relayPlaybackPlan(1,[{start:0,end:1.1}],false,false),{rate:1});
 assert.deepEqual(relayPlaybackPlan(1,[{start:0,end:4}],false,true),{rate:1});
 assert.deepEqual(relayPlaybackPlan(1,[],false,false),{rate:1});
});
test('metadata-only stalled relay seeks into retained media before confirming playback',()=>{
 let position=1;let seeks=0;
 const video={readyState:1,paused:false,seeking:false,playbackRate:1,
  buffered:{length:1,start:()=>35,end:()=>37},
  get currentTime(){return position;},set currentTime(value){position=value;seeks++;this.seeking=true;},
 };
 assert.equal(recoverRelayPlayback(video),false);
 assert.equal(position,36.91);assert.equal(seeks,1);
 assert.equal(recoverRelayPlayback(video),false);assert.equal(seeks,1);
 video.seeking=false;video.readyState=2;
 assert.equal(recoverRelayPlayback(video),true);assert.equal(seeks,1);
});
test('relay recovery does not seek or confirm before metadata or buffered data',()=>{
 const video={readyState:0,currentTime:0,paused:true,seeking:false,playbackRate:1,
  buffered:{length:0,start:()=>{throw new Error('no range');},end:()=>{throw new Error('no range');}}};
 assert.equal(recoverRelayPlayback(video),false);assert.equal(video.currentTime,0);
 video.readyState=1;
 assert.equal(recoverRelayPlayback(video),false);assert.equal(video.currentTime,0);
});
