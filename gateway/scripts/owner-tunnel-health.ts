import { get, type IncomingMessage } from "node:http";

/** Separate a transient probe failure from a response by the wrong service. */
export type OwnerHealth = "healthy" | "unavailable" | "wrong-service";

export async function readOwnerHealth(port: number): Promise<OwnerHealth> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return "unavailable";
  try {
    // Environment proxies can answer even a loopback fetch. Use a one-shot
    // connection to this exact local endpoint; never follow redirects.
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const req = get({
        hostname: "127.0.0.1", port, path: "/health",
        agent: false, signal: AbortSignal.timeout(500),
      }, resolve);
      req.on("error", reject);
    });
    const status = response.statusCode ?? 0;
    if (status < 200 || status >= 300) {
      response.destroy();
      return status >= 500 ? "unavailable" : "wrong-service";
    }
    let text = "";
    response.setEncoding("utf8");
    for await (const chunk of response) text += chunk;
    const data = JSON.parse(text) as { ok?: boolean; service?: string; lab?: boolean } | null;
    return data?.ok === true && data.service === "local-bridge" && data.lab === false
      ? "healthy" : "wrong-service";
  } catch (error) {
    return error instanceof SyntaxError ? "wrong-service" : "unavailable";
  }
}

/** Only an already-running agent gets grace. The stop latch stays separate and authoritative. */
export class OwnerHealthWindow {
  private misses = 0;

  shouldStop(health: OwnerHealth): boolean {
    if (health === "wrong-service") return true;
    if (health === "healthy") {
      this.misses = 0;
      return false;
    }
    return ++this.misses >= 3;
  }
}
