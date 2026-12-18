/**
 * SM-35 / SM-36: installing a plugin. The marketplace flow previews, shows the permissions for approval and
 * installs; the package flow (an upload or an address) also remembers which inputs were reviewed, so an install
 * is allowed only while the inputs are still the reviewed ones.
 */
import type { PluginPreview } from "./types";

export type InstallFlow =
  | { s: "previewing" }
  | { s: "review"; preview: PluginPreview; approved: boolean }
  | { s: "installing"; preview: PluginPreview }
  | { s: "failed"; preview: PluginPreview | null; message: string };

export type InstallEvent =
  | { type: "previewed"; preview: PluginPreview }
  | { type: "approve"; approved: boolean }
  | { type: "install" }
  | { type: "failed"; message: string }
  | { type: "retry" };

export const previewing: InstallFlow = { s: "previewing" };

/** An install needs the operator's approval unless the preview says none is required. */
export function mayInstall(flow: InstallFlow): boolean {
  return flow.s === "review" && flow.preview.compatible && (flow.approved || !flow.preview.requiresApproval);
}

export function installReducer(flow: InstallFlow, event: InstallEvent): InstallFlow {
  switch (event.type) {
    case "previewed":
      if (flow.s !== "previewing") return flow;
      return { s: "review", preview: event.preview, approved: false };
    case "approve":
      if (flow.s !== "review") return flow;
      return { ...flow, approved: event.approved };
    case "install":
      if (!mayInstall(flow) || flow.s !== "review") return flow;
      return { s: "installing", preview: flow.preview };
    case "failed":
      if (flow.s === "previewing") return { s: "failed", preview: null, message: event.message };
      if (flow.s === "installing") return { s: "failed", preview: flow.preview, message: event.message };
      return flow;
    case "retry":
      if (flow.s !== "failed") return flow;
      // A failed install goes back to the review (approval asked again); a failed preview starts over.
      return flow.preview ? { s: "review", preview: flow.preview, approved: false } : previewing;
  }
}

export type PackageFlow =
  | { s: "input" }
  | { s: "reviewing"; inputsKey: string }
  | { s: "reviewed"; preview: PluginPreview; approved: boolean; inputsKey: string }
  | { s: "installing"; preview: PluginPreview; inputsKey: string }
  | { s: "failed"; message: string; preview: PluginPreview | null; inputsKey: string };

export type PackageEvent =
  /** The files, address or mode changed: whatever was reviewed no longer applies. */
  | { type: "inputsChanged" }
  | { type: "review"; inputsKey: string }
  | { type: "reviewed"; inputsKey: string; preview: PluginPreview }
  | { type: "approve"; approved: boolean }
  | { type: "install"; inputsKey: string }
  | { type: "installFailed"; message: string }
  | { type: "reviewFailed"; inputsKey: string; message: string };

export const packageInput: PackageFlow = { s: "input" };

/** The upload / address switch is locked while a request runs. */
export const packageBusy = (flow: PackageFlow): boolean => flow.s === "reviewing" || flow.s === "installing";

export function mayInstallPackage(flow: PackageFlow, inputsKey: string): boolean {
  return flow.s === "reviewed" && flow.inputsKey === inputsKey && flow.preview.compatible
    && (flow.approved || !flow.preview.requiresApproval);
}

export function packageReducer(flow: PackageFlow, event: PackageEvent): PackageFlow {
  switch (event.type) {
    case "inputsChanged":
      return packageBusy(flow) ? flow : packageInput;
    case "review":
      if (packageBusy(flow)) return flow;
      return { s: "reviewing", inputsKey: event.inputsKey };
    case "reviewed":
      if (flow.s !== "reviewing" || flow.inputsKey !== event.inputsKey) return flow;
      return { s: "reviewed", preview: event.preview, approved: false, inputsKey: event.inputsKey };
    case "reviewFailed":
      if (flow.s !== "reviewing" || flow.inputsKey !== event.inputsKey) return flow;
      return { s: "failed", message: event.message, preview: null, inputsKey: event.inputsKey };
    case "approve":
      if (flow.s !== "reviewed") return flow;
      return { ...flow, approved: event.approved };
    case "install":
      if (!mayInstallPackage(flow, event.inputsKey) || flow.s !== "reviewed") return flow;
      return { s: "installing", preview: flow.preview, inputsKey: flow.inputsKey };
    case "installFailed":
      if (flow.s !== "installing") return flow;
      return { s: "failed", message: event.message, preview: flow.preview, inputsKey: flow.inputsKey };
  }
}
