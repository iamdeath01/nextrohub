import assert from "node:assert/strict";
import test from "node:test";
import { connectionLabel, formatDuration, gamepadMessage, InputArbiter } from "./input.ts";
import { buttonIndex, customButtonInput, defaultBindings, defaultQuickButtons, defaultCustomButtonPosition, defaultTouchSettings, mappedInput, mergeTouchInput, normalizeCustomButtons, normalizeTouchSettings, normalizedBindings, screenLookGain, touchProfileStorageKey, touchSettingsForSession } from "./touchProfile.ts";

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

test("legacy per-game touch settings migrate with defaults for custom buttons", () => {
  const migrated = normalizeTouchSettings("PRAGMATA", {
    size: 112,
    opacity: 48,
    layout: { face: { x: 71, y: 67 } },
    mode: "gamepad",
    rightStickMode: "keys",
    sensitivity: 22,
    bindings: { Y: "KeyG" },
    showExtra: true,
    quickButtons: ["Y", "Y", "x", "B"],
  });

  assert.equal(migrated.size, 112);
  assert.equal(migrated.opacity, 48);
  assert.deepEqual(migrated.layout.face, { x: 71, y: 67 });
  assert.deepEqual(migrated.layout.leftStick, { x: 12, y: 77 });
  assert.equal(migrated.mode, "gamepad");
  assert.equal(migrated.bindings.Y, "KeyG");
  assert.deepEqual(migrated.customButtons, []);
  assert.deepEqual(migrated.quickButtons, ["Y", "B"]);
  assert.deepEqual(defaultTouchSettings("PRAGMATA").customButtons, []);
  assert.equal(defaultTouchSettings("PRAGMATA").screenMode, "look");
  assert.equal(defaultTouchSettings("PRAGMATA").sensitivity, 18);
  assert.equal(defaultTouchSettings("PRAGMATA").showLookJoystick, false);
  assert.equal(migrated.screenMode, "look");
  assert.equal(migrated.showLookJoystick, false);
  assert.equal(touchProfileStorageKey("PRAGMATA"), "nextrohub:touch-controls:v5:pragmata");
  assert.notEqual(touchProfileStorageKey("Pragmata"), touchProfileStorageKey("Other Game"));
});

test("screen gesture settings normalize and retain per-game values", () => {
  const saved = normalizeTouchSettings("A game", {
    screenMode: "cursor",
    sensitivity: 200,
    showLookJoystick: true,
    layout: { leftStick: { x: 17, y: 72 } },
    bindings: { A: "KeyG" },
  });
  assert.equal(saved.screenMode, "cursor");
  assert.equal(saved.sensitivity, 200);
  assert.equal(saved.showLookJoystick, true);
  assert.deepEqual(saved.layout.leftStick, { x: 17, y: 72 });
  assert.equal(saved.bindings.A, "KeyG");

  const invalid = normalizeTouchSettings("A game", { screenMode: "warp", sensitivity: 9000, showLookJoystick: "yes" });
  assert.equal(invalid.screenMode, "look");
  assert.equal(invalid.sensitivity, 2000);
  assert.equal(invalid.showLookJoystick, false);
  assert.equal(normalizeTouchSettings("A game", { sensitivity: 0 }).sensitivity, 1);
  assert.equal(normalizeTouchSettings("A game", { sensitivity: "bad" }).sensitivity, 18);
});

test("screen look gain scales sensitivity by one tenth within safe limits", () => {
  assert.equal(screenLookGain(18), 1.8);
  assert.equal(screenLookGain(1), 0.1);
  assert.equal(screenLookGain(200), 20);
  assert.equal(screenLookGain(2000), 200);
  assert.equal(screenLookGain(5000), 200);
  assert.equal(screenLookGain(Number.NaN), 1.8);
});

test("new sessions start in Camera without losing saved controls or sensitivity", () => {
  const saved = touchSettingsForSession("A game", { screenMode: "cursor", sensitivity: 1000,
    bindings: { A: "KeyG" }, layout: { face: { x: 80, y: 65 } }, buttonColors: { RT: "#FF7777" } });
  assert.equal(saved.screenMode, "look");
  assert.equal(saved.sensitivity, 1000);
  assert.equal(saved.bindings.A, "KeyG");
  assert.deepEqual(saved.layout.face, { x: 80, y: 65 });
  assert.deepEqual(saved.buttonColors, { RT: "#ff7777" });
});

test("per-button colours survive reload without allowing invalid styles or changing actions", () => {
  const custom = { id: "custom-use", label: "Use", action: "KeyF", position: { x: 50, y: 30 } };
  const saved = normalizeTouchSettings("RE9", { customButtons: [custom], buttonColors: {
    RT: "#ff7777", LT: "#64B5FF", leftStick: "#69dd9a", "custom-use": "#b497ff", A: "url(evil)", B: "red", "unknown": "#ffffff" } });
  const reloaded = normalizeTouchSettings("RE9", JSON.parse(JSON.stringify(saved)));
  assert.deepEqual(reloaded.buttonColors, { RT: "#ff7777", LT: "#64b5ff", leftStick: "#69dd9a", "custom-use": "#b497ff" });
  assert.deepEqual(reloaded.customButtons, [{ ...custom, behavior: "hold", dragLook: false, size: 100 }]);
  assert.equal(reloaded.bindings.RT, "MouseLeft");
  assert.deepEqual(normalizeTouchSettings("RE9", {}).buttonColors, {});
});

test("ordered relative camera packets preserve held Fire and Aim until their owners release", () => {
  const arbiter = new InputArbiter();
  arbiter.apply("fire", { type: "mouse", dx: 0, dy: 0, buttons: 1 });
  arbiter.apply("aim", { type: "mouse", dx: 0, dy: 0, buttons: 2 });
  assert.deepEqual(arbiter.apply("camera-motion", { type: "mouse", dx: 1000, dy: 0 }), [{ type: "mouse", dx: 1000, dy: 0, buttons: 3 }]);
  arbiter.apply("fire", { type: "mouse", dx: 0, dy: 0, buttons: 0 });
  assert.equal(arbiter.apply("camera-motion", { type: "mouse", dx: 1000, dy: 0 })[0].buttons, 2);
  arbiter.releaseAll();
  assert.deepEqual(arbiter.apply("camera-motion", { type: "mouse", dx: 5, dy: 0 }), [{ type: "mouse", dx: 5, dy: 0 }]);
});

test("custom touch buttons normalize, validate, and cap stored values", () => {
  const saved = [
    { id: "one", label: "  Very long custom label  ", action: "KeyF", position: { x: -40, y: 140 } },
    { id: "one", label: "Duplicate", action: "MouseLeft", position: { x: 50, y: 50 } },
    { id: "unsafe", label: "Escape OS", action: "MetaLeft", position: { x: 50, y: 50 } },
    { id: "none", label: "No action", action: "None", position: { x: 50, y: 50 } },
    { id: "two", label: "Aim", action: "MouseMiddle", position: { x: "bad", y: 50 } },
    ...Array.from({ length: 8 }, (_, index) => ({ id: `extra-${index}`, label: `Extra ${index}`, action: "Enter", position: defaultCustomButtonPosition(index) })),
  ];
  const normalized = normalizeCustomButtons(saved);

  assert.equal(normalized.length, 6);
  assert.equal(normalized[0].label, "Very long cu");
  assert.equal(normalized[0].action, "KeyF");
  assert.deepEqual(normalized[0].position, { x: 6, y: 92 });
  assert.equal(normalized[1].action, "MouseMiddle");
  assert.deepEqual(normalized[1].position, defaultCustomButtonPosition(1));
  assert.equal(normalized.some(button => button.action === "MetaLeft" || button.action === "None"), false);
});

test("custom key and mouse buttons share state without premature releases", () => {
  const bindings = defaultBindings("A game");
  const custom = [
    { id: "custom-a", label: "Action", action: "Space", position: defaultCustomButtonPosition(0) },
    { id: "custom-b", label: "Alt action", action: "Space", position: defaultCustomButtonPosition(1) },
    { id: "custom-click", label: "Click", action: "MouseLeft", position: defaultCustomButtonPosition(2) },
    { id: "custom-aim", label: "Aim", action: "MouseRight", position: defaultCustomButtonPosition(3) },
    { id: "custom-middle", label: "Middle", action: "MouseMiddle", position: defaultCustomButtonPosition(3) },
  ];
  const gamepadButtons = Array(17).fill(0);
  gamepadButtons[buttonIndex.A] = 1;
  gamepadButtons[buttonIndex.RT] = 1;
  const base = mappedInput([], gamepadButtons, bindings, "mouse");
  const allPressed = mergeTouchInput(base, customButtonInput(custom, new Set(custom.map(button => button.id))));
  assert.deepEqual([...allPressed.keys], ["Space"]);
  assert.equal(allPressed.mouseButtons, 7);

  const oneCustomKeyRemains = mergeTouchInput(base, customButtonInput(custom, new Set(["custom-b", "custom-click", "custom-aim", "custom-middle"])));
  assert.deepEqual([...oneCustomKeyRemains.keys], ["Space"], "releasing one matching button keeps the key held by another");
  assert.equal(oneCustomKeyRemains.mouseButtons, 7, "overlapping left/right actions and the middle button remain held");

  gamepadButtons[buttonIndex.A] = 0;
  gamepadButtons[buttonIndex.RT] = 0;
  const customOnly = mergeTouchInput(mappedInput([], gamepadButtons, bindings, "mouse"), customButtonInput(custom, new Set(["custom-b", "custom-middle"])));
  assert.deepEqual([...customOnly.keys], ["Space"]);
  assert.equal(customOnly.mouseButtons, 4);

  const released = mergeTouchInput(mappedInput([], gamepadButtons, bindings, "mouse"), customButtonInput(custom, new Set()));
  assert.deepEqual([...released.keys], []);
  assert.equal(released.mouseButtons, 0);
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
