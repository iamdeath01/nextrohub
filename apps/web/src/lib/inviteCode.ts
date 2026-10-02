const INVITE_CODE = /^[A-Za-z0-9_-]{43}$/;

function parseInviteFragment(fragment: string) {
  const params = new URLSearchParams(fragment.startsWith("#") ? fragment.slice(1) : fragment);
  const codes = params.getAll("invite");
  if (codes.length !== 1 || [...params.keys()].some(key => key !== "invite")) return "";
  return INVITE_CODE.test(codes[0]) ? codes[0] : "";
}

export function inviteCodeFromFragment(fragment?: string) {
  if (fragment === undefined) {
    if (typeof window === "undefined") return "";
    fragment = window.location.hash;
  }
  return parseInviteFragment(fragment);
}

export function removeInviteCodeFromFragment(fragment: string, code: string) {
  if (!INVITE_CODE.test(code) || parseInviteFragment(fragment) !== code) return fragment;
  return "";
}

export function clearInviteCodeFragment(code: string) {
  if (typeof window === "undefined") return;
  const nextHash = removeInviteCodeFromFragment(window.location.hash, code);
  if (nextHash === window.location.hash) return;
  const url = `${window.location.pathname}${window.location.search}${nextHash}`;
  window.history.replaceState(window.history.state, "", url);
}
