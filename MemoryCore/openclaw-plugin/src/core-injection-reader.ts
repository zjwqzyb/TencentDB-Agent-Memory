/** Transitional explicit read: SDK 1.0.1-beta.1 drops readCore parameters. */
import http from "node:http";
import https from "node:https";

export interface CoreInjectionReaderConfig {
  endpoint: string;
  apiKey: string;
  serviceId: string;
  teamId: string;
  agentId: string;
  userId: string;
  rejectUnauthorized?: boolean;
  timeoutMs?: number;
}

export function createCoreInjectionReader(cfg: CoreInjectionReaderConfig): () => Promise<unknown> {
  const endpoint = new URL(`${cfg.endpoint.replace(/\/+$/, "")}/v3/core/read`);
  if (!["https:", "http:"].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error("Invalid memory endpoint");
  }
  const body = JSON.stringify({ purpose: "injection", team_id: cfg.teamId, agent_id: cfg.agentId, user_id: cfg.userId });
  return () => new Promise((resolve, reject) => {
    const request = endpoint.protocol === "https:" ? https.request : http.request;
    const req = request(endpoint, {
      method: "POST",
      rejectUnauthorized: cfg.rejectUnauthorized !== false,
      headers: { Authorization: `Bearer ${cfg.apiKey}`, "x-tdai-service-id": cfg.serviceId,
        "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
    }, (res) => {
      let size = 0;
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 2 * 1024 * 1024) req.destroy(new Error("Memory injection response too large"));
        else chunks.push(chunk);
      });
      res.on("error", () => reject(new Error("Memory injection response failed")));
      res.on("end", () => {
        if (res.statusCode !== 200) return reject(new Error("Memory injection request rejected"));
        try {
          const envelope = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (envelope.code !== 0 || !envelope.data || typeof envelope.data !== "object") throw new Error();
          resolve(envelope.data);
        } catch {
          reject(new Error("Memory injection response invalid"));
        }
      });
    });
    const timer = setTimeout(() => req.destroy(new Error("Memory injection request timed out")), cfg.timeoutMs ?? 5000);
    req.on("close", () => clearTimeout(timer));
    req.on("error", () => reject(new Error("Memory injection request failed")));
    req.end(body);
  });
}
