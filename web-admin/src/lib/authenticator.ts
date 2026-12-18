/**
 * SM-62: the account's authenticator (TOTP) as one wizard, and one status per form of the account page, so an
 * error of one form is never shown beside another and the enable and disable codes are separate fields.
 */

export type Authenticator =
  | { s: "off" }
  | { s: "enrolling"; secret: string; uri: string; code: string; submitting: boolean; error: string }
  | { s: "recovery"; codes: readonly string[]; saved: boolean }
  | { s: "on" }
  | { s: "disabling"; password: string; code: string; submitting: boolean; error: string };

export type AuthenticatorEvent =
  | { type: "begin"; secret: string; uri: string }
  | { type: "editCode"; code: string }
  | { type: "editPassword"; password: string }
  | { type: "submit" }
  /** Enabling went through; `codes` are shown once. */
  | { type: "enabled"; codes: readonly string[] }
  | { type: "failed"; message: string }
  | { type: "codesSaved"; saved: boolean }
  | { type: "finish" }
  | { type: "startDisable" }
  | { type: "disabled" }
  | { type: "cancel" };

export const authenticatorFor = (enabled: boolean): Authenticator => (enabled ? { s: "on" } : { s: "off" });

export const submitting = (state: Authenticator): boolean =>
  (state.s === "enrolling" || state.s === "disabling") && state.submitting;

export function authenticatorReducer(state: Authenticator, event: AuthenticatorEvent): Authenticator {
  switch (event.type) {
    case "begin":
      if (state.s !== "off") return state;
      return { s: "enrolling", secret: event.secret, uri: event.uri, code: "", submitting: false, error: "" };
    case "editCode":
      if ((state.s !== "enrolling" && state.s !== "disabling") || state.submitting) return state;
      return { ...state, code: event.code, error: "" };
    case "editPassword":
      if (state.s !== "disabling" || state.submitting) return state;
      return { ...state, password: event.password, error: "" };
    case "submit":
      if (state.s === "enrolling" && !state.submitting && state.code.trim()) return { ...state, submitting: true, error: "" };
      if (state.s === "disabling" && !state.submitting && state.password && state.code.trim()) return { ...state, submitting: true, error: "" };
      return state;
    case "enabled":
      if (state.s !== "enrolling" || !state.submitting) return state;
      return { s: "recovery", codes: event.codes, saved: false };
    case "failed":
      if ((state.s !== "enrolling" && state.s !== "disabling") || !state.submitting) return state;
      return { ...state, submitting: false, error: event.message };
    case "codesSaved":
      if (state.s !== "recovery") return state;
      return { ...state, saved: event.saved };
    case "finish":
      // The recovery codes are shown once: the wizard ends only after the operator says they are kept.
      if (state.s !== "recovery" || !state.saved) return state;
      return { s: "on" };
    case "startDisable":
      if (state.s !== "on") return state;
      return { s: "disabling", password: "", code: "", submitting: false, error: "" };
    case "disabled":
      if (state.s !== "disabling" || !state.submitting) return state;
      return { s: "off" };
    case "cancel":
      if (state.s === "enrolling" && !state.submitting) return { s: "off" };
      if (state.s === "disabling" && !state.submitting) return { s: "on" };
      return state;
  }
}

/** The status of one form of the account page (password, authenticator, recovery codes, hosts). */
export type FormStatus = { s: "idle" } | { s: "saving" } | { s: "error"; message: string };
export const formIdle: FormStatus = { s: "idle" };
export const formSaving = (status: FormStatus): boolean => status.s === "saving";
export const formError = (status: FormStatus): string => (status.s === "error" ? status.message : "");

/** Starts a save unless that form is saving already; returns null when refused. */
export function beginForm(status: FormStatus): FormStatus | null {
  return status.s === "saving" ? null : { s: "saving" };
}
