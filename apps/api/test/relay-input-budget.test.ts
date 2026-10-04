import assert from "node:assert/strict";
import test from "node:test";
import { RelayInputBudget } from "../src/relayInputBudget.js";

test("60 Hz high-gain split motion leaves room for reliable fire and movement", () => {
  const budget = new RelayInputBudget();
  for (let frame = 0; frame < 60; frame++) {
    for (let packet = 0; packet < 8; packet++) assert.equal(budget.accept({ type: "mouse", dx: 1000, dy: -500, buttons: 3 }, 10_000 + frame * 16), "allow");
    assert.equal(budget.accept({ type: "mouse", dx: 0, dy: 0, buttons: frame % 2 }, 10_000 + frame * 16), "allow");
    assert.equal(budget.accept({ type: "key", code: "KeyW", down: frame % 2 === 0 }, 10_000 + frame * 16), "allow");
  }
  assert.equal(budget.accept({ type: "mouse", dx: 0, dy: 0, buttons: 0 }, 11_010), "allow");
});

test("relay motion, replaceable state and reliable transitions remain bounded", () => {
  const motion = new RelayInputBudget();
  for (let i = 0; i < 600; i++) assert.equal(motion.accept({ type: "mouse", dx: 1, dy: 0 }, 100), "allow");
  assert.equal(motion.accept({ type: "mouse", dx: 1, dy: 0 }, 100), "close");
  const state = new RelayInputBudget();
  for (let i = 0; i < 90; i++) assert.equal(state.accept({ type: "pointer", x: 0.5, y: 0.5 }, 100), "allow");
  assert.equal(state.accept({ type: "pointer", x: 0.5, y: 0.5 }, 100), "drop");
  const malformed = new RelayInputBudget();
  for (let i = 0; i < 120; i++) assert.equal(malformed.accept({ type: "mouse", dx: Infinity, dy: 0 }, 100), "allow");
  assert.equal(malformed.accept({ type: "mouse", dx: Infinity, dy: 0 }, 100), "close", "invalid deltas cannot use the larger motion allowance");
});

test("cumulative camera state cannot consume reliable button allowance", () => {
  const budget = new RelayInputBudget();
  for(let i=0;i<90;i++) assert.equal(budget.accept({type:"camera",epoch:0,total_x:i,total_y:0,sequence:i},100),"allow");
  assert.equal(budget.accept({type:"camera",epoch:0,total_x:91,total_y:0,sequence:91},100),"drop");
  assert.equal(budget.accept({type:"mouse",dx:0,dy:0,buttons:0},100),"allow");
});
