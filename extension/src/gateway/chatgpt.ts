/** Experimental ChatGPT transport. Runs in the local VS Code extension host;
 * no profiles, cookies, credentials, browser automation ports or external servers. */
const { createLocalTransport } = require("./chatgpt-local.cjs") as { createLocalTransport: (options: {extensionId: string}) => {
  token: string;
  listen(port?: number): Promise<number>;
  request(value: {session: string; prompt: string; signal?: AbortSignal}): Promise<string>;
  close(): Promise<void>;
} };
export class ChatGPTConnection {
  private bridge?: ReturnType<typeof createLocalTransport>;
  private port?: number;
  private starting = false;
  private epoch = 0;
  async start(extensionId: string): Promise<number> {
    if (this.bridge || this.starting) throw new Error("ChatGPT bridge is already running or starting. Disconnect it first.");
    if (!/^[a-p]{32}$/.test(extensionId)) throw new Error("Invalid Chrome extension ID.");
    this.starting = true;
    const epoch = ++this.epoch;
    const bridge = createLocalTransport({extensionId});
    try {
      const port = await bridge.listen();
      if (epoch !== this.epoch) { await bridge.close(); throw new Error("Bridge start was cancelled."); }
      this.bridge = bridge; this.port = port; return port;
    } finally { this.starting = false; }
  }
  pairing(): {port: number; token: string} | undefined {
    return this.bridge && this.port ? {port:this.port,token:this.bridge.token} : undefined;
  }
  request(session: string, prompt: string, signal?: AbortSignal): Promise<string> {
    if (!this.bridge) return Promise.reject(new Error("ChatGPT is not connected. Run Kairo: Connect ChatGPT Chrome tab, then pair the selected tab. Nothing was sent."));
    return this.bridge.request({session,prompt,signal});
  }
  async stop() { this.epoch++; const bridge=this.bridge;this.bridge=undefined;this.port=undefined;await bridge?.close(); }
}
export const chatGPTConnection = new ChatGPTConnection();
