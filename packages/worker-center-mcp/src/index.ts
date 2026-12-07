import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { getFreshDb } from "./freshness.js";

const server = new McpServer({ name: "worker-center", version: "1.0.0" });

function toolError(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    content: [{ type: "text" as const, text: `Error: ${message}` }],
    isError: true as const,
  };
}

function textResult(text: string, warning: string | null = null) {
  return { content: [{ type: "text" as const, text: warning ? `${warning}\n\n${text}` : text }] };
}

// A newline or a | inside a value (a worker's traceback, a listing title) would start a new row or column.
function formatCell(value: unknown): string {
  return String(value ?? "").replace(/\|/g, "\\|").replace(/\r\n|\r|\n/g, "\\n");
}

function formatTable(columns: string[], rows: unknown[][]): string {
  if (rows.length === 0) return "No results.";
  const header = columns.join(" | ");
  const sep = columns.map(() => "---").join(" | ");
  const body = rows.map((r) => r.map(formatCell).join(" | ")).join("\n");
  return `${header}\n${sep}\n${body}`;
}

function formatRows(rows: Record<string, unknown>[]): string {
  const keys = Object.keys(rows[0] ?? {});
  return formatTable(keys, rows.map((r) => keys.map((k) => r[k])));
}

// ─── worker_status ───────────────────────────────────────────────────────────

server.tool(
  "worker_status",
  "Get recent run history for workers. Shows last N runs with status, duration, and errors.",
  {
    worker: z.string().optional().describe("Filter to a specific worker name. Omit for all workers."),
    limit: z.number().int().min(1).max(200).default(20).describe("Number of recent runs to return."),
    errorsOnly: z.boolean().default(false).describe("Only show failed runs."),
  },
  async ({ worker, limit, errorsOnly }) => {
    try {
      const { db, warning } = getFreshDb();
      let sql = `SELECT worker_name, status, message, started_at, finished_at,
        ROUND((julianday(finished_at) - julianday(started_at)) * 86400, 1) as duration_s
        FROM worker_runs WHERE 1=1`;
      const params: unknown[] = [];

      if (worker) {
        sql += " AND worker_name = ?";
        params.push(worker);
      }
      if (errorsOnly) {
        sql += " AND status IN ('error', 'timeout')";
      }
      sql += " ORDER BY started_at DESC LIMIT ?";
      params.push(limit);

      const rows = db.prepare(sql).all(...params) as Record<string, unknown>[];
      return textResult(formatRows(rows), warning);
    } catch (err) {
      return toolError(err);
    }
  }
);

// ─── price_history ───────────────────────────────────────────────────────────

server.tool(
  "price_history",
  "Query delta-only price change history for tracked products. Each row represents a price change.",
  {
    worker: z.string().optional().describe("Filter by worker (price_watch, retail_monitor, apple_refurb, etc.)"),
    productKey: z.string().optional().describe("Filter by product_key for a specific item."),
    limit: z.number().int().min(1).max(200).default(30).describe("Max rows to return."),
  },
  async ({ worker, productKey, limit }) => {
    try {
      const { db, warning } = getFreshDb();
      let sql = `SELECT worker, product_key, product_label, retailer, price, prev_price,
        ROUND(price - COALESCE(prev_price, price), 2) as delta, currency, recorded_at
        FROM price_history WHERE 1=1`;
      const params: unknown[] = [];

      if (worker) {
        sql += " AND worker = ?";
        params.push(worker);
      }
      if (productKey) {
        sql += " AND product_key = ?";
        params.push(productKey);
      }
      sql += " ORDER BY recorded_at DESC LIMIT ?";
      params.push(limit);

      const rows = db.prepare(sql).all(...params) as Record<string, unknown>[];
      return textResult(formatRows(rows), warning);
    } catch (err) {
      return toolError(err);
    }
  }
);

// ─── price_alerts ────────────────────────────────────────────────────────────

server.tool(
  "price_alerts",
  "Get recent price drops — items where price decreased from previous observation.",
  {
    minDropPct: z.number().min(0).max(100).default(5).describe("Minimum drop percentage to include."),
    days: z.number().min(1).max(90).default(7).describe("Look back N days."),
    limit: z.number().int().min(1).max(100).default(20).describe("Max results."),
  },
  async ({ minDropPct, days, limit }) => {
    try {
      const { db, warning } = getFreshDb();
      const sql = `SELECT worker, product_key, product_label, retailer,
        price, prev_price,
        ROUND((prev_price - price) / prev_price * 100, 1) as drop_pct,
        url, recorded_at
        FROM price_history
        WHERE prev_price IS NOT NULL
          AND price < prev_price
          AND ROUND((prev_price - price) / prev_price * 100, 1) >= ?
          AND recorded_at >= datetime('now', '-' || ? || ' days')
        ORDER BY drop_pct DESC
        LIMIT ?`;

      const rows = db.prepare(sql).all(minDropPct, days, limit) as Record<string, unknown>[];
      return textResult(
        rows.length === 0 ? `No drops ≥${minDropPct}% in the last ${days} days.` : formatRows(rows),
        warning
      );
    } catch (err) {
      return toolError(err);
    }
  }
);

// ─── listings ────────────────────────────────────────────────────────────────

server.tool(
  "listings",
  "Query active marketplace listings (apple-refurb, facebook, kijiji, ebay-sold).",
  {
    source: z.string().optional().describe("Filter by source (apple-refurb, facebook, kijiji, ebay-sold)."),
    sku: z.string().optional().describe("Filter by SKU (m4-base, m4-pro-12, m4-pro-14)."),
    maxPrice: z.number().optional().describe("Maximum price filter."),
    limit: z.number().int().min(1).max(200).default(30).describe("Max results."),
  },
  async ({ source, sku, maxPrice, limit }) => {
    try {
      const { db, warning } = getFreshDb();
      let sql = `SELECT source, title, price, currency, sku, sku_label,
        ram_gb, storage_gb, location, url, first_seen, last_seen
        FROM listings WHERE disappeared IS NULL`;
      const params: unknown[] = [];

      if (source) {
        sql += " AND source = ?";
        params.push(source);
      }
      if (sku) {
        sql += " AND sku = ?";
        params.push(sku);
      }
      if (maxPrice !== undefined) {
        sql += " AND price <= ?";
        params.push(maxPrice);
      }
      sql += " ORDER BY last_seen DESC LIMIT ?";
      params.push(limit);

      const rows = db.prepare(sql).all(...params) as Record<string, unknown>[];
      return textResult(formatRows(rows), warning);
    } catch (err) {
      return toolError(err);
    }
  }
);

// ─── job_pipeline ────────────────────────────────────────────────────────────

server.tool(
  "job_pipeline",
  "View job application verdict cache — what was applied to, skipped, and why. verdict_json contains the full decision.",
  {
    status: z.enum(["qualified", "rejected"]).optional().describe("Filter by the qualified flag inside verdict_json. Omit for all."),
    limit: z.number().int().min(1).max(100).default(30).describe("Max results."),
  },
  async ({ status, limit }) => {
    try {
      const { db, warning } = getFreshDb();
      let sql = `SELECT source, job_id, verdict_json, cached_at FROM job_verdict_cache WHERE 1=1`;
      const params: unknown[] = [];

      if (status) {
        sql += ` AND json_extract(verdict_json, '$.qualified') = ?`;
        params.push(status === "qualified" ? 1 : 0);
      }
      sql += " ORDER BY cached_at DESC LIMIT ?";
      params.push(limit);

      const rows = db.prepare(sql).all(...params) as Record<string, unknown>[];
      return textResult(formatRows(rows), warning);
    } catch (err) {
      return toolError(err);
    }
  }
);

// ─── worker_notifications ────────────────────────────────────────────────────

server.tool(
  "worker_notifications",
  "Recent alert delivery log — what was sent, to which channel, success/failure.",
  {
    worker: z.string().optional().describe("Filter by worker name."),
    channel: z.string().optional().describe("Filter by channel (imessage, ntfy, report)."),
    limit: z.number().int().min(1).max(100).default(20).describe("Max results."),
  },
  async ({ worker, channel, limit }) => {
    try {
      const { db, warning } = getFreshDb();
      let sql = `SELECT worker_name, channel, success, title, error, sent_at
        FROM worker_notifications WHERE 1=1`;
      const params: unknown[] = [];

      if (worker) {
        sql += " AND worker_name = ?";
        params.push(worker);
      }
      if (channel) {
        sql += " AND channel = ?";
        params.push(channel);
      }
      sql += " ORDER BY sent_at DESC LIMIT ?";
      params.push(limit);

      const rows = db.prepare(sql).all(...params) as Record<string, unknown>[];
      return textResult(formatRows(rows), warning);
    } catch (err) {
      return toolError(err);
    }
  }
);

// ─── worker_query (freeform read-only SQL) ───────────────────────────────────

const MAX_QUERY_ROWS = 500;

// SQLite applies most PRAGMA settings while it compiles the statement, before the reader/readonly check below can
// look: "PRAGMA busy_timeout = 99999" compiles as a read, and "PRAGMA case_sensitive_like = 1" is refused by that check
// with its setting already on the cached connection. So a PRAGMA is checked on the text, before prepare, and only the
// ones that describe the schema may run. SQLite skips blanks, comments and empty statements in front, and EXPLAIN
// [QUERY PLAN] compiles what follows it, so those are looked past first.
// The blanks are the bundled SQLite tokenizer's (sqlite3.c, sqlite3GetToken): case CC_SPACE starts on a space, \t, \n,
// \f or \r and runs on while sqlite3Isspace holds, which adds \v; case CC_BOM takes a UTF-8 byte-order mark as a blank
// anywhere between tokens. A \v that starts a run is an SQLite error, so skipping it here only refuses more.
const BLANK = String.raw`[ \t\n\v\f\r\uFEFF]|--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)`;
const SKIPPED = new RegExp(`^(?:${BLANK}|;)+`);
const GAP = new RegExp(`^(?:${BLANK})*`);
// A keyword ends where an identifier character can't follow; SQLite names take $ and any non-ASCII character.
const keyword = (word: string) => new RegExp(String.raw`^${word}(?![\w$\u0080-\uffff])`, "i");
const EXPLAIN = keyword("EXPLAIN");
const QUERY = keyword("QUERY");
const PLAN = keyword("PLAN");
const PRAGMA = keyword("PRAGMA");
// A name as SQLite reads one: bare, "double-quoted", [bracketed], `backticked` or 'single-quoted'.
const NAME = /^(?:[A-Za-z_\u0080-\uffff][\w$\u0080-\uffff]*|"(?:[^"]|"")*"|\[[^\]]*\]|`(?:[^`]|``)*`|'(?:[^']|'')*')/;

// The PRAGMAs that only describe the schema: none has a setting, whatever its argument.
const SCHEMA_PRAGMAS = ["table_list", "table_info", "table_xinfo", "index_list", "index_info", "index_xinfo", "foreign_key_list"];
const PRAGMA_REFUSED =
  `PRAGMA blocked: this server is read-only. Allowed: PRAGMA [schema.]${SCHEMA_PRAGMAS.slice(0, -1).join(", ")} or ` +
  `${SCHEMA_PRAGMAS.at(-1)}, each with an optional (name). Most other pragmas can be read with SELECT * FROM pragma_<name>.`;

const unquote = (name: string) => (/^["[`']/.test(name) ? name.slice(1, -1) : name).toLowerCase();

/** True for `PRAGMA [schema.]name[(arg)]` with a schema pragma for name, and nothing after it but blanks and ";". */
function schemaPragma(head: string): boolean {
  let rest = head.replace(PRAGMA, "");
  const take = (token: RegExp): string | null => {
    rest = rest.replace(GAP, "");
    const found = token.exec(rest)?.[0] ?? null;
    if (found !== null) rest = rest.slice(found.length);
    return found;
  };
  let name = take(NAME);
  if (name !== null && take(/^\./) !== null) name = take(NAME);
  if (name === null || !SCHEMA_PRAGMAS.includes(unquote(name))) return false;
  if (take(/^\(/) !== null && (take(NAME) === null || take(/^\)/) === null)) return false;
  return rest.replace(SKIPPED, "") === "";
}

/** True for SQL whose first statement is a PRAGMA that is not a schema pragma. */
function blockedPragma(sql: string): boolean {
  const skip = (text: string, word?: RegExp) => (word ? text.replace(word, "") : text).replace(SKIPPED, "");
  let head = skip(sql);
  while (EXPLAIN.test(head)) {
    head = skip(head, EXPLAIN);
    if (QUERY.test(head)) head = skip(skip(head, QUERY), PLAN);
  }
  return PRAGMA.test(head) && !schemaPragma(head);
}

server.tool(
  "worker_query",
  "Execute freeform read-only SQL against market.db. Blocks mutating statements. Use for advanced queries not covered by other tools.",
  {
    sql: z.string().describe("SQL SELECT query to execute."),
    limit: z
      .number()
      .int()
      .min(1)
      .max(MAX_QUERY_ROWS)
      .default(50)
      .describe("Max rows returned. Reading stops there, whatever LIMIT the SQL has."),
  },
  async ({ sql, limit }) => {
    try {
      if (blockedPragma(sql)) {
        return toolError(PRAGMA_REFUSED);
      }
      const { db, warning } = getFreshDb();
      const stmt = db.prepare(sql);
      // SQLite's own verdict on the compiled statement, not a keyword list: the list it replaces blocked
      // reads like LIKE '%drop%' or replace(). The connection is opened read-only underneath either way.
      if (!stmt.reader || !stmt.readonly) {
        return toolError("Mutating SQL blocked. This server is read-only.");
      }
      const columns = stmt.columns().map((c) => c.name);
      const rows: unknown[][] = [];
      let truncated = false;
      // Row by row, so the cap holds even when the SQL hides it (a trailing -- comment swallowed the
      // LIMIT this used to append) and an endless recursive query stops instead of hanging the server.
      for (const row of stmt.raw(true).iterate() as IterableIterator<unknown[]>) {
        if (rows.length === limit) {
          truncated = true;
          break;
        }
        rows.push(row);
      }
      const raise = limit < MAX_QUERY_ROWS ? ` or raise limit, up to ${MAX_QUERY_ROWS}` : "";
      const note = truncated ? `\n\n(Stopped at ${limit} rows. Narrow the query${raise}.)` : "";
      return textResult(formatTable(columns, rows) + note, warning);
    } catch (err) {
      return toolError(err);
    }
  }
);

// ─── Start ───────────────────────────────────────────────────────────────────

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

process.on("unhandledRejection", (err) => { console.error("[worker-center-mcp] Unhandled rejection:", err); process.exit(1); });
process.on("uncaughtException", (err) => { console.error("[worker-center-mcp] Uncaught exception:", err); process.exit(1); });

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
