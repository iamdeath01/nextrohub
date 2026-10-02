export type HostSetupIntent = { addPcAfterAuth: boolean; authenticated: boolean };

export function beginHostSetupIntent(authenticated: boolean) {
  return {
    openSetup: authenticated,
    openAuth: !authenticated,
    intent: { addPcAfterAuth: !authenticated, authenticated: false } satisfies HostSetupIntent,
  };
}

export function markHostSetupAuthenticated(intent: HostSetupIntent): HostSetupIntent {
  return intent.addPcAfterAuth ? { ...intent, authenticated: true } : intent;
}

export function finishHostSetupAuth(intent: HostSetupIntent) {
  return {
    openSetup: intent.addPcAfterAuth && intent.authenticated,
    intent: { addPcAfterAuth: false, authenticated: false } satisfies HostSetupIntent,
  };
}
