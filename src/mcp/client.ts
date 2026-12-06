/**
 * Thin MCP client over the Streamable HTTP transport.
 *
 * Deliberately dependency-free: the NSE endpoints answer plain JSON-RPC POSTs
 * (application/json) and are stateless, but SSE responses and session ids are
 * handled too so the same client works against standard MCP servers.
 */

interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id?: number | string | null;
  result?: unknown;
  error?: JsonRpcError;
}

const PROTOCOL_VERSION = "2025-06-18";
const CLIENT_INFO = { name: "orb-screener", version: "0.1.0" };

export interface ToolResult {
  isError?: boolean;
  content?: { type: string; text?: string }[];
}

/** Anything that can call an MCP tool - lets tests swap in a fake server. */
export interface ToolCaller {
  callTool<T = unknown>(name: string, args?: Record<string, unknown>): Promise<T>;
}

function parseSse(body: string, id: number): JsonRpcResponse | null {
  for (const block of body.split(/\r?\n\r?\n/)) {
    const data = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .join("");
    if (!data) continue;
    try {
      const parsed = JSON.parse(data) as JsonRpcResponse;
      if (parsed.id === id || (parsed.id === undefined && parsed.result !== undefined)) return parsed;
    } catch {
      // ignore non-JSON keepalive frames
    }
  }
  return null;
}

export class McpClient {
  private nextId = 1;
  private sessionId: string | null = null;
  private initialized = false;
  private initPromise: Promise<void> | null = null;

  constructor(
    readonly url: string,
    private readonly timeoutMs = 20000,
  ) {}

  private async post(payload: unknown): Promise<{ status: number; contentType: string; body: string }> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };
    if (this.sessionId) headers["Mcp-Session-Id"] = this.sessionId;

    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetch(this.url, {
          method: "POST",
          headers,
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        const sid = res.headers.get("mcp-session-id");
        if (sid) this.sessionId = sid;
        const body = await res.text();
        if (res.status === 429 || res.status >= 500) {
          lastError = new Error(`MCP HTTP ${res.status} ${res.statusText}`);
          await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
          continue;
        }
        if (!res.ok) throw new Error(`MCP HTTP ${res.status} ${res.statusText} (${this.url})`);
        return { status: res.status, contentType: res.headers.get("content-type") ?? "", body };
      } catch (err) {
        lastError = err;
        if (attempt === 2) break;
        await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  private parse(body: string, contentType: string, id: number): JsonRpcResponse | null {
    if (!body.trim()) return null;
    if (contentType.includes("text/event-stream")) return parseSse(body, id);
    try {
      const parsed = JSON.parse(body) as JsonRpcResponse | JsonRpcResponse[];
      if (Array.isArray(parsed)) return parsed.find((p) => p.id === id) ?? parsed[0] ?? null;
      return parsed;
    } catch {
      // Some servers send SSE without the header.
      return parseSse(body, id);
    }
  }

  private async rpc<T>(method: string, params: Record<string, unknown>): Promise<T> {
    const id = this.nextId++;
    const { contentType, body } = await this.post({ jsonrpc: "2.0", id, method, params });
    const response = this.parse(body, contentType, id);
    if (!response) throw new Error(`empty MCP response for ${method}`);
    if (response.error) throw new Error(`MCP ${method} failed (${response.error.code}): ${response.error.message}`);
    return response.result as T;
  }

  async ensureInitialized(): Promise<void> {
    if (this.initialized) return;
    if (!this.initPromise) {
      this.initPromise = (async () => {
        await this.rpc("initialize", {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: CLIENT_INFO,
        });
        // Notification - no id, no meaningful response.
        await this.post({ jsonrpc: "2.0", method: "notifications/initialized" }).catch(() => undefined);
        this.initialized = true;
      })().catch((err) => {
        this.initPromise = null;
        throw err;
      });
    }
    return this.initPromise;
  }

  async listTools(): Promise<{ name: string; description?: string }[]> {
    await this.ensureInitialized();
    const result = await this.rpc<{ tools?: { name: string; description?: string }[] }>("tools/list", {});
    return result.tools ?? [];
  }

  /** Calls a tool and returns the parsed JSON payload from its text content. */
  async callTool<T = unknown>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    await this.ensureInitialized();
    const result = await this.rpc<ToolResult>("tools/call", { name, arguments: args });
    const text = (result.content ?? [])
      .filter((c) => c.type === "text" && typeof c.text === "string")
      .map((c) => c.text as string)
      .join("");
    if (result.isError) throw new Error(`tool ${name} returned an error: ${text.slice(0, 300)}`);
    if (!text) return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      // Some tools return plain text (e.g. a disclaimer or a scalar).
      return text as unknown as T;
    }
  }
}

/** Runs `worker` over `items` with a bounded number of in-flight promises. */
export async function mapLimit<T, R>(items: T[], limit: number, worker: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length || 1) }, async () => {
    for (;;) {
      const index = cursor++;
      if (index >= items.length) return;
      results[index] = await worker(items[index] as T, index);
    }
  });
  await Promise.all(runners);
  return results;
}
