import assert from "node:assert/strict";
import test from "node:test";
import { clearInviteCodeFragment, inviteCodeFromFragment, removeInviteCodeFromFragment } from "./inviteCode.ts";

const code = "Abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG";

test("reads only the exact invite fragment key", () => {
  assert.equal(code.length, 43);
  assert.equal(inviteCodeFromFragment(`#invite=${code}`), code);
  assert.equal(inviteCodeFromFragment(`#campaign=fall&invite=${code}`), "");
  assert.equal(inviteCodeFromFragment("#play"), "");
  assert.equal(inviteCodeFromFragment(""), "");
});

test("malformed and duplicate invite fragments never produce a claim code", () => {
  assert.equal(inviteCodeFromFragment("#invite=short"), "");
  assert.equal(inviteCodeFromFragment(`#invite=${code}!`), "");
  assert.equal(inviteCodeFromFragment(`#invite=${code}&invite=${code}`), "");
  assert.equal(inviteCodeFromFragment(`#invite=${code}&other=value`), "");
});

test("clears only the one valid matching invite fragment", () => {
  assert.equal(removeInviteCodeFromFragment(`#invite=${code}`, code), "");
  assert.equal(removeInviteCodeFromFragment(`#invite=${code}`, `${code.slice(0, -1)}Z`), `#invite=${code}`);
  assert.equal(removeInviteCodeFromFragment("#play", code), "#play");
  assert.equal(removeInviteCodeFromFragment(`#invite=${code}&campaign=fall`, code), `#invite=${code}&campaign=fall`);
  assert.equal(removeInviteCodeFromFragment(`#invite=${code}&invite=${code}`, code), `#invite=${code}&invite=${code}`);
});

test("successful-claim cleanup leaves unrelated browser fragments untouched", () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  let replacedUrl = "";
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      location: { hash: "#play", pathname: "/", search: "?from=invite" },
      history: { state: { route: true }, replaceState: (_state, _title, url) => { replacedUrl = url; } },
    },
  });
  try {
    clearInviteCodeFragment(code);
    assert.equal(replacedUrl, "");
    globalThis.window.location.hash = `#invite=${code}`;
    clearInviteCodeFragment(code);
    assert.equal(replacedUrl, `/?from=invite`);
  } finally {
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else delete globalThis.window;
  }
});
