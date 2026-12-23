import type { AnyWidgetBundleModel } from "./types";

export function reportStatus(
  model: AnyWidgetBundleModel,
  state: "loading" | "ready" | "error" | "disposed",
  phase?: "load" | "initialize" | "render",
  cause?: unknown,
): void {
  const failure =
    state === "error"
      ? {
          phase,
          name: cause instanceof Error ? cause.name : "Error",
          message: cause instanceof Error ? cause.message : String(cause),
          stack: cause instanceof Error ? (cause.stack ?? "") : "",
        }
      : undefined;

  if (failure) {
    console.error("Anywidget bundle lifecycle failed.", cause);
  }

  try {
    const report = { type: "anywidget-bundle:status", version: 1, state };

    if (failure) {
      model.send({ ...report, error: failure });
    } else {
      model.send(report);
    }
  } catch (error) {
    console.error("Could not report anywidget bundle status.", error);
  }
}
