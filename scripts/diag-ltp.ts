import { McpClient } from "../src/mcp/client.js";
import { DEFAULT_CONFIG } from "../src/config.js";

const client = new McpClient(DEFAULT_CONFIG.mcp.history.url, 30000);

const today = "2026-12-06";
for (const symbol of ["RELIANCE", "TCS", "HDFCBANK"]) {
  for (const tool of ["get_ltp_by_date", "get_stock_history"]) {
    try {
      const res = await client.callTool(tool, { symbol, date: today });
      const s = JSON.stringify(res);
      console.log(`${symbol} ${tool}: ${s.slice(0, 200)}`);
    } catch (err) {
      console.log(`${symbol} ${tool}: ERROR ${(err as Error).message.slice(0, 120)}`);
    }
  }
  console.log("---");
}
