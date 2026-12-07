import { after, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// Drives the real server over stdio against a temp market.db. The refresh path runs a fake `scp`
// from a temp bin folder put first on PATH, so no test ever reaches the Mac Mini.

const serverPath = join(dirname(fileURLToPath(import.meta.url)), "index.js");

const FAKE_SCP = `#!/bin/sh
echo "$*" >> "$FAKE_SCP_LOG"
if [ -z "$FAKE_SCP_SRC" ]; then echo "ssh: connect to host fake-mini port 22: Connection refused" >&2; exit 1; fi
for last; do :; done
cp "$FAKE_SCP_SRC" "$last"
`;

// The columns the tools read, as worker-center's shared/market_db.py creates them.
const SCHEMA = `
CREATE TABLE worker_runs (id INTEGER PRIMARY KEY AUTOINCREMENT, worker_name TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'ok',
  message TEXT, details TEXT, started_at TEXT NOT NULL DEFAULT (datetime('now')), finished_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE worker_notifications (id INTEGER PRIMARY KEY AUTOINCREMENT, worker_name TEXT NOT NULL, channel TEXT NOT NULL,
  success INTEGER NOT NULL, error TEXT, title TEXT, sent_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE price_history (id INTEGER PRIMARY KEY AUTOINCREMENT, worker TEXT NOT NULL, product_key TEXT NOT NULL, product_label TEXT,
  retailer TEXT, price REAL NOT NULL, prev_price REAL, currency TEXT DEFAULT 'CAD', url TEXT,
  recorded_at TEXT NOT NULL DEFAULT (datetime('now')), UNIQUE(worker, product_key, recorded_at));
CREATE TABLE listings (id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, external_id TEXT, title TEXT NOT NULL, price REAL,
  currency TEXT DEFAULT 'CAD', url TEXT, location TEXT, sku TEXT, sku_label TEXT, ram_gb INTEGER, storage_gb INTEGER,
  first_seen TEXT, last_seen TEXT, disappeared TEXT);
CREATE TABLE job_verdict_cache (source TEXT NOT NULL, job_id TEXT NOT NULL, verdict_json TEXT NOT NULL,
  cached_at TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY (source, job_id));
`;

const RUNS = 120;

/** The runner's started_at format: Python's datetime.now(timezone.utc).isoformat(). */
function hoursAgo(h: number): string {
  return new Date(Date.now() - h * 3600e3).toISOString().replace("Z", "+00:00");
}

/** A market.db whose newest worker run is `latestRunHoursAgo` old; `runs: false` leaves worker_runs empty. */
function makeDb(path: string, { latestRunHoursAgo = 1, runs = true } = {}): void {
  const db = new Database(path);
  db.exec(SCHEMA);
  if (runs) {
    const run = db.prepare("INSERT INTO worker_runs (worker_name, status, message, started_at, finished_at) VALUES (?,?,?,?,?)");
    for (let i = 0; i < RUNS; i++) {
      const at = hoursAgo(latestRunHoursAgo + i + 1);
      run.run(`w${i % 3}`, i % 10 === 0 ? "error" : "ok", `run ${i}`, at, at);
    }
    const at = hoursAgo(latestRunHoursAgo);
    run.run("fb_watch", "error", "Traceback (most recent call last):\n  File a | b\nValueError: bad", at, at);
  }
  const listing = db.prepare("INSERT INTO listings (source, title, price, sku, last_seen) VALUES (?,?,?,?,datetime('now'))");
  listing.run("facebook", "Free desk, pick up today", 0, null);
  listing.run("facebook", "Mac mini M4 16/256", 520, "m4-base");
  listing.run("kijiji", "Mac mini M4 Pro", 1450, "m4-pro-12");
  const note = db.prepare("INSERT INTO worker_notifications (worker_name, channel, success, title) VALUES (?,?,?,?)");
  note.run("price_watch", "imessage", 1, "Price drop: Dyson V15 -18%");
  note.run("job_hunter", "report", 1, "3 new jobs");
  db.close();
}

interface Env {
  dir: string;
  db: string;
  scpLog: string;
}

// Every temp folder this file makes, removed once its tests are done.
const made: string[] = [];
after(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

function setup(opts: { latestRunHoursAgo?: number; runs?: boolean } = {}): Env {
  const dir = mkdtempSync(join(tmpdir(), "worker-center-mcp-"));
  made.push(dir);
  const db = join(dir, "market.db");
  makeDb(db, opts);
  return { dir, db, scpLog: join(dir, "scp.log") };
}

function scpCalls(env: Env): number {
  return existsSync(env.scpLog) ? readFileSync(env.scpLog, "utf8").trim().split("\n").length : 0;
}

let fakeBin: string | null = null;
function fakeScpDir(): string {
  if (!fakeBin) {
    fakeBin = mkdtempSync(join(tmpdir(), "worker-center-mcp-bin-"));
    made.push(fakeBin);
    writeFileSync(join(fakeBin, "scp"), FAKE_SCP);
    chmodSync(join(fakeBin, "scp"), 0o755);
  }
  return fakeBin;
}

async function connect(env: Env, extra: Record<string, string> = {}): Promise<{ client: Client; transport: StdioClientTransport }> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath],
    env: {
      PATH: `${fakeScpDir()}${delimiter}${process.env.PATH ?? ""}`,
      HOME: env.dir,
      WORKER_CENTER_DB: env.db,
      WORKER_CENTER_REMOTE_HOST: "fake-mini",
      FAKE_SCP_LOG: env.scpLog,
      ...extra,
    },
    stderr: "pipe",
  });
  const client = new Client({ name: "worker-center-mcp-test", version: "1.0.0" });
  await client.connect(transport);
  return { client, transport };
}

/** Runs `body` against a fresh server; kills the server afterwards even if a query left it spinning. */
async function withServer(
  env: Env,
  body: (call: (name: string, args: Record<string, unknown>) => Promise<{ text: string; isError: boolean }>) => Promise<void>,
  extra: Record<string, string> = {}
): Promise<void> {
  const { client, transport } = await connect(env, extra);
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = await client.callTool({ name, arguments: args }, undefined, { timeout: 5000 });
    const content = r.content as { type: string; text: string }[];
    return { text: content.map((c) => c.text).join("\n"), isError: r.isError === true };
  };
  try {
    await body(call);
  } finally {
    const pid = transport.pid;
    await client.close();
    if (pid) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    }
  }
}

/** Data rows of a formatRows table: everything after the header and the --- line. */
function dataLines(text: string): string[] {
  const lines = text.split("\n");
  const sep = lines.findIndex((l) => /^---( \| ---)*$/.test(l));
  assert.ok(sep >= 1, `no table in:\n${text}`);
  const rest = lines.slice(sep + 1);
  const end = rest.findIndex((l) => l === "");
  return end === -1 ? rest : rest.slice(0, end);
}

// ─── tool input checks ────────────────────────────────────────────────────────

test("listings maxPrice 0 returns only the free listing, not every listing", async () => {
  await withServer(setup(), async (call) => {
    const r = await call("listings", { maxPrice: 0 });
    assert.equal(r.isError, false, r.text);
    const rows = dataLines(r.text);
    assert.equal(rows.length, 1, r.text);
    assert.match(rows[0]!, /Free desk/);
  });
});

test("a fractional limit is refused by the input check, not by SQLite", async () => {
  await withServer(setup(), async (call) => {
    for (const [name, args] of [
      ["worker_status", { limit: 2.5 }],
      ["listings", { limit: 1.5 }],
      ["worker_query", { sql: "SELECT 1", limit: 2.5 }],
    ] as const) {
      const r = await call(name, args);
      assert.equal(r.isError, true, `${name} accepted ${JSON.stringify(args)}`);
      assert.match(r.text, /integer/i, `${name}: ${r.text}`);
    }
  });
});

test("a multi-line message with a pipe stays one table row", async () => {
  await withServer(setup(), async (call) => {
    const r = await call("worker_status", { worker: "fb_watch" });
    const rows = dataLines(r.text);
    assert.equal(rows.length, 1, r.text);
    assert.equal(rows[0]!.split(" | ").length, 6, `the | inside the message made an extra column: ${rows[0]}`);
  });
});

// ─── worker_query: the row cap ────────────────────────────────────────────────

test("worker_query keeps its row cap when the SQL ends in a -- comment", async () => {
  await withServer(setup(), async (call) => {
    const r = await call("worker_query", { sql: "SELECT id FROM worker_runs -- newest first", limit: 5 });
    assert.equal(r.isError, false, r.text);
    assert.equal(dataLines(r.text).length, 5, r.text);
  });
});

test("worker_query keeps its row cap when LIMIT appears in a string or a subquery", async () => {
  await withServer(setup(), async (call) => {
    for (const sql of [
      "SELECT id FROM worker_runs WHERE message NOT LIKE '%LIMIT 1%'",
      "SELECT id FROM (SELECT id FROM worker_runs LIMIT 3) UNION ALL SELECT id FROM worker_runs",
      "SELECT id FROM worker_runs LIMIT 100000",
    ]) {
      const r = await call("worker_query", { sql, limit: 5 });
      assert.equal(r.isError, false, r.text);
      assert.equal(dataLines(r.text).length, 5, `${sql}\n${r.text}`);
      assert.match(r.text, /Stopped at 5 rows/, r.text);
    }
  });
});

test("an endless query ending in a comment returns the cap and the server keeps answering", async () => {
  await withServer(setup(), async (call) => {
    const r = await call("worker_query", {
      sql: "WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n) SELECT x FROM n -- all of them",
      limit: 3,
    });
    assert.deepEqual(dataLines(r.text), ["1", "2", "3"], r.text);
    const next = await call("worker_status", { limit: 1 });
    assert.equal(next.isError, false, next.text);
  });
});

// Not fixed yet. An aggregate over an endless query never hands back its first row, so the row cap never gets a say,
// and better-sqlite3 has no query timeout: the server spins at full CPU and every later call times out until the
// process is killed. A fix runs the query in a worker thread that is ended at a deadline.
test(
  "an aggregate over an endless query is stopped, and the server keeps answering",
  { todo: "worker_query has no query timeout; the server hangs", timeout: 20_000 },
  async () => {
    await withServer(setup(), async (call) => {
      const r = await call("worker_query", {
        sql: "WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n) SELECT count(*) FROM n",
      });
      assert.equal(r.isError, true, r.text);
      const next = await call("worker_status", { limit: 1 });
      assert.equal(next.isError, false, next.text);
    });
  }
);

// ─── worker_query: what counts as a read ──────────────────────────────────────

test("worker_query runs reads that only mention a blocked word", async () => {
  await withServer(setup(), async (call) => {
    for (const sql of [
      "SELECT title FROM worker_notifications WHERE title LIKE '%drop%'",
      "SELECT replace(title, 'Mac mini', 'mini') AS t FROM listings",
      "SELECT worker_name FROM worker_runs WHERE message = 'update'",
      "SELECT id FROM worker_runs /* delete me later */ WHERE id = 1",
    ]) {
      const r = await call("worker_query", { sql });
      assert.equal(r.isError, false, `${sql}\n${r.text}`);
    }
  });
});

test("worker_query runs PRAGMA table_info, the pragma it means to allow", async () => {
  await withServer(setup(), async (call) => {
    const r = await call("worker_query", { sql: "PRAGMA table_info(worker_runs)" });
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /started_at/);
  });
});

/** The connection settings a PRAGMA could change, read with the pragma_* table functions, which can only read. */
const PRAGMA_STATE =
  "SELECT (SELECT * FROM pragma_busy_timeout) AS busy, (SELECT * FROM pragma_locking_mode) AS locking, " +
  "(SELECT * FROM pragma_threads) AS threads, (SELECT * FROM pragma_max_page_count) AS pages, " +
  "(SELECT * FROM pragma_hard_heap_limit) AS heap, (SELECT * FROM pragma_soft_heap_limit) AS soft, " +
  "(SELECT * FROM pragma_cache_size) AS cache, (SELECT * FROM pragma_temp_store) AS temp, " +
  "(SELECT * FROM pragma_query_only) AS query_only, 'a' LIKE 'A' AS nocase";

/** Sends each SQL to one server and lists those that ran or changed a setting, reading the settings after each. */
async function pragmasThatTookEffect(
  call: (name: string, args: Record<string, unknown>) => Promise<{ text: string; isError: boolean }>,
  sqls: string[]
): Promise<string[]> {
  const read = async () => {
    const r = await call("worker_query", { sql: PRAGMA_STATE });
    assert.equal(r.isError, false, r.text);
    return dataLines(r.text).join("\n");
  };
  let last = await read();
  const took: string[] = [];
  for (const sql of sqls) {
    const r = await call("worker_query", { sql });
    const now = await read();
    if (!r.isError || now !== last) took.push(`${JSON.stringify(sql)} ${r.isError ? "refused" : "ran"}; settings ${last} -> ${now}`);
    last = now;
  }
  return took;
}

// SQLite applies most PRAGMA settings while it compiles the statement, so the reader/readonly check after prepare saw
// "PRAGMA busy_timeout = 99999" as a read and the setting stayed on the cached connection (review of R145, 2026-12-07).
test("worker_query refuses every PRAGMA that sets something, and the connection keeps its settings", async () => {
  await withServer(setup(), async (call) => {
    const took = await pragmasThatTookEffect(call, [
      "PRAGMA locking_mode = EXCLUSIVE",
      "PRAGMA busy_timeout = 99999",
      "PRAGMA mmap_size = 1000000",
      "PRAGMA wal_autocheckpoint = 1",
      "PRAGMA max_page_count = 1",
      "PRAGMA threads = 8",
      "PRAGMA hard_heap_limit = 1000",
      "PRAGMA soft_heap_limit = 1000",
      "PRAGMA cache_size = 1",
      "PRAGMA temp_store = MEMORY",
      "PRAGMA case_sensitive_like = 1",
      "PRAGMA query_only = 1",
      "PRAGMA optimize",
      "PRAGMA mmap_size",
      // Spellings a keyword check misses: no space after PRAGMA, EXPLAIN in front, comments and empty statements
      // before it, a schema name, a quoted pragma name.
      "PRAGMA/**/busy_timeout = 1234",
      "EXPLAIN PRAGMA threads = 3",
      "EXPLAIN QUERY PLAN PRAGMA threads = 5",
      "/* note */ PRAGMA main.locking_mode = EXCLUSIVE",
      "-- note\nPRAGMA busy_timeout = 2222",
      ";; PRAGMA busy_timeout = 4444",
      'pragma "busy_timeout" = 4321',
      "PRAGMA table_info(listings); PRAGMA busy_timeout = 5555",
      // A setting behind an allowed read, or spelled with a schema or quotes the way an allowed read may be.
      "PRAGMA table_info(listings) -- c\nPRAGMA busy_timeout = 6666",
      "PRAGMA main . busy_timeout = 7777",
      'PRAGMA "main"."busy_timeout" = 8888',
      "PRAGMA [busy_timeout] = 9999",
      "PRAGMA 'busy_timeout' = 1111",
      "PRAGMA `threads` = 2",
    ]);
    assert.deepEqual(took, []);
  });
});

// SQLite's tokenizer also skips a vertical tab that follows another blank (case CC_SPACE loops on sqlite3Isspace, which
// is 0x09-0x0d and space) and a UTF-8 byte-order mark between any two tokens (case CC_BOM). With these in front a
// PRAGMA got past the text rule; locking_mode EXCLUSIVE then held the database against every worker's write.
test("worker_query refuses a PRAGMA behind a vertical tab or a byte-order mark, also after EXPLAIN [QUERY PLAN]", async () => {
  await withServer(setup(), async (call) => {
    const took = await pragmasThatTookEffect(call, [
      " \vPRAGMA busy_timeout = 99999",
      "\t\vPRAGMA locking_mode = EXCLUSIVE",
      "/* x */ \vPRAGMA threads = 7",
      "--x\n\vPRAGMA temp_store = MEMORY",
      "\n\vPRAGMA case_sensitive_like = 1",
      " \vPRAGMA query_only = 1",
      "\v PRAGMA busy_timeout = 11",
      "\uFEFFPRAGMA busy_timeout = 1",
      " \uFEFF \vPRAGMA locking_mode = EXCLUSIVE",
      "EXPLAIN \vPRAGMA cache_size = 3",
      "EXPLAIN \uFEFFPRAGMA threads = 6",
      "EXPLAIN QUERY PLAN \vPRAGMA busy_timeout = 10",
      "EXPLAIN QUERY PLAN \uFEFFPRAGMA busy_timeout = 12",
      "\uFEFFEXPLAIN \uFEFFQUERY \vPLAN \uFEFF PRAGMA locking_mode = EXCLUSIVE",
    ]);
    assert.deepEqual(took, []);
  });
});

// The PRAGMAs that only describe the schema, in the spellings people write: a schema name, a quoted or bracketed
// name, a comment after. Before this the refusal said table_info runs and then refused most ways of writing it.
const SCHEMA_PRAGMAS = ["table_list", "table_info", "table_xinfo", "index_list", "index_info", "index_xinfo", "foreign_key_list"];

test("worker_query still runs the reads the PRAGMA rule allows", async () => {
  await withServer(setup(), async (call) => {
    for (const [sql, expect] of [
      ["PRAGMA table_list", /listings/],
      ["pragma TABLE_INFO('listings');", /storage_gb/],
      ["/* the columns */ PRAGMA table_info(worker_runs)", /started_at/],
      ["PRAGMA table_info(listings) -- the columns", /storage_gb/],
      ["PRAGMA table_info(listings) /* c */", /storage_gb/],
      ["PRAGMA table_info([listings])", /storage_gb/],
      ["PRAGMA table_info(`listings`)", /storage_gb/],
      ['PRAGMA table_info("listings")', /storage_gb/],
      ["PRAGMA main.table_info(listings)", /storage_gb/],
      ['PRAGMA "main" . "table_info" ( "listings" ) ;', /storage_gb/],
      ["EXPLAIN PRAGMA main.table_info(listings)", /opcode/],
      ["PRAGMA table_list(listings)", /listings/],
      ["PRAGMA table_xinfo(listings)", /disappeared/],
      ["PRAGMA index_list(price_history)", /sqlite_autoindex_price_history_1/],
      ["PRAGMA index_info(sqlite_autoindex_price_history_1)", /product_key/],
      ["PRAGMA index_xinfo(sqlite_autoindex_price_history_1)", /recorded_at/],
      ["PRAGMA foreign_key_list(listings)", /No results/],
      ['EXPLAIN QUERY PLAN SELECT * FROM listings WHERE "price" > 0', /SCAN listings/],
      ["SELECT name FROM pragma_table_info('worker_runs')", /finished_at/],
      ["SELECT name FROM pragma_table_list WHERE name = 'listings'", /listings/],
      ["SELECT * FROM pragma_user_version", /user_version/],
      ["SELECT 'PRAGMA busy_timeout = 1' AS words", /PRAGMA busy_timeout = 1/],
    ] as const) {
      const r = await call("worker_query", { sql });
      assert.equal(r.isError, false, `${sql}\n${r.text}`);
      assert.match(r.text, expect, sql);
    }
  });
});

test("a refused PRAGMA is told exactly which ones run", async () => {
  await withServer(setup(), async (call) => {
    const r = await call("worker_query", { sql: "PRAGMA user_version" });
    assert.equal(r.isError, true, r.text);
    const listed = /Allowed: PRAGMA \[schema\.\](.+?), each with an optional \(name\)\./.exec(r.text)?.[1];
    assert.ok(listed, r.text);
    assert.deepEqual(listed.split(/, | or /), SCHEMA_PRAGMAS);
    assert.match(r.text, /SELECT \* FROM pragma_<name>/);
  });
});

test("worker_query keeps both columns when two share a name", async () => {
  await withServer(setup(), async (call) => {
    const r = await call("worker_query", { sql: "SELECT 1 AS a, 2 AS a" });
    assert.deepEqual(dataLines(r.text), ["1 | 2"], r.text);
  });
});

test("worker_query refuses every write and leaves the file as it was", async () => {
  const env = setup();
  const copy = join(env.dir, "copy.db");
  await withServer(env, async (call) => {
    for (const sql of [
      "insert into worker_runs (worker_name) values ('x') returning id",
      "UPDATE worker_runs SET status = 'ok' RETURNING id",
      "DELETE FROM worker_runs RETURNING id",
      "PRAGMA journal_mode = wal",
      "PRAGMA user_version = 7",
      "ATTACH ':memory:' AS m",
      `VACUUM INTO '${copy}'`,
      "DROP TABLE listings",
      "SELECT 1; DELETE FROM worker_runs",
    ]) {
      const r = await call("worker_query", { sql });
      assert.equal(r.isError, true, `ran: ${sql}\n${r.text}`);
    }
  });
  const db = new Database(env.db, { readonly: true });
  const { n } = db.prepare("SELECT COUNT(*) AS n FROM worker_runs").get() as { n: number };
  const { user_version } = db.prepare("PRAGMA user_version").get() as { user_version: number };
  db.close();
  assert.equal(n, RUNS + 1);
  assert.equal(user_version, 0);
  assert.equal(existsSync(copy), false, "VACUUM INTO wrote a copy");
});

test("an empty query gets a plain error", async () => {
  await withServer(setup(), async (call) => {
    const r = await call("worker_query", { sql: "   " });
    assert.equal(r.isError, true);
    assert.doesNotMatch(r.text, /LIMIT/, r.text);
  });
});

// ─── freshness: clock, restart, refresh ───────────────────────────────────────

test("fresh data is served without a refresh", async () => {
  const env = setup({ latestRunHoursAgo: 23.9 });
  await withServer(env, async (call) => {
    const r = await call("worker_status", { limit: 1 });
    assert.equal(r.isError, false, r.text);
    assert.doesNotMatch(r.text, /h old/);
  });
  assert.equal(scpCalls(env), 0);
});

test("stale data tries one refresh, then the next call is throttled", async () => {
  const env = setup({ latestRunHoursAgo: 30 });
  await withServer(env, async (call) => {
    const first = await call("worker_status", { limit: 1 });
    assert.match(first.text, /30\.0h old.*Connection refused/);
    const second = await call("worker_status", { limit: 1 });
    assert.match(second.text, /throttled/);
  });
  assert.equal(scpCalls(env), 1);
});

test("data past 72h is refused when the refresh fails", async () => {
  await withServer(setup({ latestRunHoursAgo: 100 }), async (call) => {
    const r = await call("worker_status", { limit: 1 });
    assert.equal(r.isError, true);
    assert.match(r.text, /72h freshness limit/);
  });
});

test("a refresh that brings a non-database keeps the local copy and leaves no temp file", async () => {
  const env = setup({ latestRunHoursAgo: 30 });
  const junk = join(env.dir, "junk.bin");
  writeFileSync(junk, "not a database");
  await withServer(
    env,
    async (call) => {
      const r = await call("worker_status", { limit: 1 });
      assert.match(r.text, /30\.0h old.*failed/);
    },
    { FAKE_SCP_SRC: junk }
  );
  assert.deepEqual(readdirSync(env.dir).sort(), ["junk.bin", "market.db", "scp.log"]);
});

test("a refresh that brings newer data replaces the local copy", async () => {
  const env = setup({ latestRunHoursAgo: 30 });
  const newer = setup({ latestRunHoursAgo: 0.5 });
  await withServer(
    env,
    async (call) => {
      const r = await call("worker_status", { limit: 1 });
      assert.equal(r.isError, false, r.text);
      assert.doesNotMatch(r.text, /h old/, r.text);
    },
    { FAKE_SCP_SRC: newer.db }
  );
});

test("a refresh never swaps in an older or empty copy", async () => {
  for (const remote of [setup({ latestRunHoursAgo: 50 }), setup({ runs: false })]) {
    const env = setup({ latestRunHoursAgo: 30 });
    await withServer(
      env,
      async (call) => {
        const r = await call("worker_status", { limit: 1 });
        assert.equal(r.isError, false, r.text);
        assert.match(r.text, /30\.0h old.*its copy is older/, r.text);
      },
      { FAKE_SCP_SRC: remote.db }
    );
    const db = new Database(env.db, { readonly: true });
    const { n } = db.prepare("SELECT COUNT(*) AS n FROM worker_runs").get() as { n: number };
    db.close();
    assert.equal(n, RUNS + 1, "the local copy was replaced");
  }
});
