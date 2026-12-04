import type { FromWebview } from "../../shared/protocol";

declare function acquireVsCodeApi(): { postMessage(msg: unknown): void; getState(): any; setState(s: unknown): void };

const api = typeof acquireVsCodeApi === "function"
  ? acquireVsCodeApi()
  : { postMessage: (m: unknown) => console.log("[kairo→host]", m), getState: () => undefined, setState: () => undefined };

/** Send a typed message to the extension host. */
export function send(msg: FromWebview): void {
  api.postMessage(msg);
}

export const webviewState = { get: () => api.getState(), set: (s: unknown) => api.setState(s) };
