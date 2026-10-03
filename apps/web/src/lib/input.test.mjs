import assert from "node:assert/strict";
import test from "node:test";
import { connectionLabel, formatDuration, gamepadMessage, InputArbiter } from "./input.ts";
import { buttonIndex, defaultBindings, defaultQuickButtons, mappedInput, normalizedBindings } from "./touchProfile.ts";

test("browser gamepad input stays inside the host protocol limits", () => {
  const message = gamepadMessage([0.03, 2, -2, 0.5, 0.7], [1.2, -1, 0.5]);
  assert.deepEqual(message.axes, [0, 1, -1, 0.5]);
  assert.equal(message.buttons.length, 17);
  assert.deepEqual(message.buttons.slice(0, 3), [1, 0, 0.5]);
});

test("connection labels prioritize latency and loss", () => {
  assert.equal(connectionLabel(), "Connecting");
  assert.equal(connectionLabel(28, 1), "Excellent");
  assert.equal(connectionLabel(70, 3), "Good");
  assert.equal(connectionLabel(30, 8), "Unstable");
});

test("session timer displays hours and minutes without negative values", () => {
  assert.equal(formatDuration(-30), "00:00");
  assert.equal(formatDuration(60 * 135 + 20), "02:15");
});

test("every touch button reaches an allowed key or mouse action", () => {
  const bindings = defaultBindings("Resident Evil Requiem");
  for (const [name, index] of Object.entries(buttonIndex)) {
    const buttons = Array(17).fill(0);
    buttons[index] = 1;
    const result = mappedInput([0, 0, 0, 0], buttons, bindings, "mouse");
    assert.ok(result.keys.size || result.mouseButtons, `${name} did not produce an action`);
  }
  const remapped = normalizedBindings("Resident Evil Requiem", { A: "KeyE", RT: "MouseRight", B: "MetaLeft" });
  assert.equal(remapped.B, "Escape", "OS shortcut keys cannot be added by saved settings");
  assert.deepEqual([...mappedInput([], [1], remapped, "mouse").keys], ["KeyE"]);
  const trigger = Array(17).fill(0); trigger[7] = 1;
  assert.equal(mappedInput([], trigger, remapped, "mouse").mouseButtons, 2);
});

test("new generic game Y confirms menus while saved button mappings remain unchanged", () => {
  const generic = defaultBindings("A Plague Tale: Requiem");
  assert.equal(generic.Y, "Enter");
  assert.equal(generic.B, "Escape");
  assert.deepEqual(defaultQuickButtons("A Plague Tale: Requiem"), ["Y", "B"]);
  const yOnly = Array(17).fill(0);
  yOnly[buttonIndex.Y] = 1;
  assert.deepEqual([...mappedInput([], yOnly, generic, "mouse").keys], ["Enter"]);

  const saved = normalizedBindings("A Plague Tale: Requiem", { Y: "KeyG", A: "KeyH" });
  assert.equal(saved.Y, "KeyG");
  assert.equal(saved.A, "KeyH");
});

test("RE9 visible phone buttons retain F interact and provide Enter confirm plus Escape back", () => {
  const bindings = defaultBindings("Resident Evil Requiem");
  assert.deepEqual(defaultQuickButtons("RE9"), ["Y", "B", "A"]);
  for (const [button, expectedKey] of [["Y", "KeyF"], ["B", "Escape"], ["A", "Enter"]]) {
    const buttons = Array(17).fill(0);
    buttons[buttonIndex[button]] = 1;
    assert.deepEqual([...mappedInput([], buttons, bindings, "mouse").keys], [expectedKey], `${button} should send ${expectedKey}`);
  }

  const saved = normalizedBindings("RE9", { Y: "KeyG", B: "KeyH", A: "KeyJ" });
  assert.deepEqual([saved.Y, saved.B, saved.A], ["KeyG", "KeyH", "KeyJ"]);
});

test("PRAGMATA phone controls use the RE Engine confirm, back, and custom-binding profile", () => {
  const bindings = defaultBindings("PRAGMATA");
  assert.deepEqual(defaultQuickButtons("PRAGMATA"), ["Y", "B", "A"]);
  for (const [button, expectedKey] of [["Y", "KeyF"], ["B", "Escape"], ["A", "Enter"]]) {
    const buttons = Array(17).fill(0);
    buttons[buttonIndex[button]] = 1;
    assert.deepEqual([...mappedInput([], buttons, bindings, "mouse").keys], [expectedKey], `${button} should send ${expectedKey}`);
  }

  const saved = normalizedBindings("PRAGMATA", { Y: "KeyG", B: "KeyH", A: "KeyJ" });
  assert.deepEqual([saved.Y, saved.B, saved.A], ["KeyG", "KeyH", "KeyJ"]);
});

test("Valorant starts with common touch bindings while RE9 defaults stay intact", () => {
  const valorant = defaultBindings("Valorant");
  assert.equal(valorant.leftUp, "KeyW");
  assert.equal(valorant.B, "ControlLeft");
  assert.equal(valorant.LB, "KeyQ");
  assert.equal(valorant.RB, "KeyE");
  assert.equal(valorant.LT, "MouseRight");
  assert.equal(valorant.RT, "MouseLeft");
  assert.equal(valorant.Y, "KeyF");
  assert.deepEqual(defaultQuickButtons("Valorant"), ["X", "Y"]);
  assert.equal(defaultBindings("Resident Evil Requiem").B, "Escape");
  assert.equal(defaultBindings("Resident Evil Requiem").Y, "KeyF");
  assert.equal(defaultBindings("RE9").Y, "KeyF");
});

test("both sticks map movement without a virtual controller driver", () => {
  const bindings = defaultBindings("Resident Evil Requiem");
  assert.deepEqual([...mappedInput([-1, -1, 0, 0], [], bindings, "mouse").keys].sort(), ["KeyA", "KeyW"]);
  assert.deepEqual([...mappedInput([0, 0, 1, -1], [], bindings, "keys").keys].sort(), ["ArrowRight", "ArrowUp"]);
  assert.equal(mappedInput([0.2, 0.2, 0, 0], [], bindings, "mouse").keys.size, 0);
});

test("input arbiter keeps a key held until its last source releases it", () => {
  const arbiter = new InputArbiter();
  assert.deepEqual(arbiter.apply("keyboard", { type: "key", code: "KeyF", down: true }),
    [{ type: "key", code: "KeyF", down: true }]);
  assert.deepEqual(arbiter.apply("touch", { type: "key", code: "KeyF", down: true }), []);
  assert.deepEqual(arbiter.releaseSource("keyboard"), []);
  assert.deepEqual(arbiter.releaseSource("touch"), [{ type: "key", code: "KeyF", down: false }]);
});

test("input arbiter merges mouse and gamepad sources without cross-release", () => {
  const arbiter = new InputArbiter();
  assert.equal(arbiter.apply("touch", { type: "mouse", dx: 0, dy: 0, buttons: 1 })[0].buttons, 1);
  assert.equal(arbiter.apply("virtual", { type: "mouse", dx: 0, dy: 0, buttons: 2 })[0].buttons, 3);
  assert.deepEqual(arbiter.releaseSource("touch"), [{ type: "mouse", dx: 0, dy: 0, buttons: 2 }]);

  const pad = (axes, buttons) => arbiter.apply("physical", gamepadMessage(axes, buttons))[0];
  pad([0.5, 0, 0, 0], [1]);
  const merged = arbiter.apply("virtual", gamepadMessage([0, -0.8, 0, 0], [0, 1]))[0];
  assert.deepEqual(merged.axes.slice(0, 2), [0.5, -0.8]);
  assert.deepEqual(merged.buttons.slice(0, 2), [1, 1]);
  const afterRelease = arbiter.releaseSource("virtual").at(-1);
  assert.deepEqual(afterRelease.axes.slice(0, 2), [0.5, 0]);
  assert.deepEqual(afterRelease.buttons.slice(0, 2), [1, 0]);
});

test("input arbiter emits safe releases for all held sources", () => {
  const arbiter = new InputArbiter();
  arbiter.apply("touch", { type: "key", code: "KeyE", down: true });
  arbiter.apply("touch", { type: "mouse", dx: 0, dy: 0, buttons: 1 });
  arbiter.apply("pad", gamepadMessage([0, -1], [1]));
  const released = arbiter.releaseAll();
  assert.deepEqual(released, [
    { type: "key", code: "KeyE", down: false },
    { type: "mouse", dx: 0, dy: 0, buttons: 0 },
    gamepadMessage([], []),
  ]);
  assert.deepEqual(arbiter.releaseAll(), []);
});
