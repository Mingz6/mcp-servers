import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const SERVER = fileURLToPath(new URL("./index.js", import.meta.url));
const REPOS_MODULE = fileURLToPath(new URL("./repos.js", import.meta.url));

// Preloaded into the server: answers GitHub from a scenario file, so no test reaches the network.
// The scenario is read on every call, so a test can change GitHub between two tool calls.
const FETCH_STUB = `
import { appendFileSync, readFileSync } from "node:fs";
const scenarioFile = process.env.FLYWHEEL_TEST_SCENARIO;
if (process.env.FLYWHEEL_TEST_NOW) {
  const fixed = Date.parse(process.env.FLYWHEEL_TEST_NOW);
  const RealDate = Date;
  globalThis.Date = class extends RealDate {
    constructor(...args) { if (args.length === 0) super(fixed); else super(...args); }
    static now() { return fixed; }
  };
}
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
globalThis.fetch = async (input) => {
  const url = new URL(String(input));
  const s = JSON.parse(readFileSync(scenarioFile, "utf-8"));
  appendFileSync(scenarioFile + ".log", url.pathname + url.search + "\\n");
  if (s.delayMs) await new Promise((r) => setTimeout(r, s.delayMs));
  if (url.host !== "api.github.com") throw new Error("test stub: unexpected host " + url.host);
  if (url.pathname === "/search/repositories") return json(200, { items: s.searchItems ?? [] });
  const m = url.pathname.match(/^\\/repos\\/([^/]+)\\/([^/]+)(\\/.*)?$/);
  const repo = m && s.repos?.[(m[1] + "/" + m[2]).toLowerCase()];
  if (!repo) return json(404, { message: "Not Found" });
  const rest = m[3] ?? "";
  if (rest === "") return json(200, { default_branch: "main", stargazers_count: 1, created_at: "2020-01-01T00:00:00Z", pushed_at: "2020-01-01T00:00:00Z", description: null, language: null });
  if (rest === "/commits/main") return json(200, { sha: repo.sha });
  if (rest.startsWith("/compare/")) {
    const compare = repo.compareByHead?.[rest.split("...")[1]] ?? repo.compare;
    return compare ? json(200, compare) : json(404, { message: "No common ancestor" });
  }
  return json(404, { message: "Not Found" });
};
`;

interface Scenario {
  repos?: Record<string, { sha: string; compare?: unknown; compareByHead?: Record<string, unknown> }>;
  searchItems?: unknown[];
  delayMs?: number;
}

interface Harness {
  call(name: string, args?: Record<string, unknown>): Promise<{ text: string; isError: boolean }>;
  readRepos(): Promise<{ repos: Array<Record<string, string>> }>;
  writeRepos(data: unknown): Promise<void>;
  setScenario(s: Scenario): Promise<void>;
  requests(): Promise<string[]>;
  restart(): Promise<void>;
  close(): Promise<void>;
  home: string;
}

// Every temp folder this file makes, removed once its tests are done.
const made: string[] = [];
after(() => Promise.all(made.map((dir) => rm(dir, { recursive: true, force: true }))));

// An undefined value in extraEnv leaves that variable out of the server's environment.
async function startHarness(scenario: Scenario, extraEnv: Record<string, string | undefined> = {}): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), "flywheel-test-"));
  made.push(dir);
  const home = join(dir, "home");
  const reposFile = join(home, ".config", "flywheel", "repos.json");
  const scenarioFile = join(dir, "scenario.json");
  const stubFile = join(dir, "fetch-stub.mjs");
  await mkdir(join(home, ".config", "flywheel"), { recursive: true });
  await writeFile(stubFile, FETCH_STUB);
  await writeFile(scenarioFile, JSON.stringify(scenario));

  let client: Client;
  async function connect() {
    const env = {
      PATH: process.env.PATH ?? "",
      HOME: home,
      GITHUB_TOKEN: "test-token",
      FLYWHEEL_WATCHLIST_PATH: join(dir, "no-watchlist.yml"),
      FLYWHEEL_TEST_SCENARIO: scenarioFile,
      ...extraEnv,
    };
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["--import", stubFile, SERVER],
      env: Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => e[1] !== undefined)),
      stderr: "ignore",
    });
    client = new Client({ name: "flywheel-test", version: "1.0.0" });
    await client.connect(transport);
  }
  await connect();

  return {
    home,
    async call(name, args = {}) {
      const res = (await client.callTool({ name, arguments: args })) as {
        content: Array<{ text?: string }>;
        isError?: boolean;
      };
      return { text: res.content.map((c) => c.text ?? "").join("\n"), isError: res.isError === true };
    },
    async readRepos() {
      return JSON.parse(await readFile(reposFile, "utf-8"));
    },
    async writeRepos(data) {
      await writeFile(reposFile, typeof data === "string" ? data : JSON.stringify(data));
    },
    async setScenario(s) {
      await writeFile(scenarioFile, JSON.stringify(s));
    },
    async requests() {
      return (await readFile(scenarioFile + ".log", "utf-8").catch(() => "")).split("\n").filter(Boolean);
    },
    async restart() {
      await client.close();
      await connect();
    },
    async close() {
      await client.close();
    },
  };
}

const TWO_REPOS: Scenario = { repos: { "o/a": { sha: "a1" }, "o/b": { sha: "b1" } } };
const addArgs = (url: string, name: string) => ({ url, name, category: "mcp", why: "test" });

test("two add_repo calls at the same time keep both repos", async () => {
  const h = await startHarness({ ...TWO_REPOS, delayMs: 30 });
  try {
    const [a, b] = await Promise.all([
      h.call("flywheel_add_repo", addArgs("https://github.com/o/a", "a")),
      h.call("flywheel_add_repo", addArgs("https://github.com/o/b", "b")),
    ]);
    assert.equal(a.isError, false, a.text);
    assert.equal(b.isError, false, b.text);
    const names = (await h.readRepos()).repos.map((r) => r.name).sort();
    assert.deepEqual(names, ["a", "b"]);
  } finally {
    await h.close();
  }
});

test("a repo retired while check_updates runs stays retired", async () => {
  const h = await startHarness(TWO_REPOS);
  try {
    await h.call("flywheel_add_repo", addArgs("https://github.com/o/a", "a"));
    await h.call("flywheel_add_repo", addArgs("https://github.com/o/b", "b"));
    await h.setScenario({ ...TWO_REPOS, delayMs: 40 });
    const check = h.call("flywheel_check_updates");
    await new Promise((r) => setTimeout(r, 60));
    const retire = await h.call("flywheel_retire_repo", { repo: "b", reason: "superseded" });
    assert.equal(retire.isError, false, retire.text);
    await check;
    const b = (await h.readRepos()).repos.find((r) => r.name === "b");
    assert.equal(b?.status, "retired");
  } finally {
    await h.close();
  }
});

test("another process reading repos.json while it is saved never sees half a file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "flywheel-torn-"));
  made.push(dir);
  await mkdir(join(dir, ".config", "flywheel"), { recursive: true });
  await writeFile(join(dir, ".config", "flywheel", "repos.json"), '{"repos":[]}');
  const writer = `const { saveRepos } = await import(process.argv[1]);
    const end = Date.now() + 1500;
    for (let i = 0; Date.now() < end; i++) await saveRepos({ repos: [{ name: "x".repeat((i * 7919) % 30000) }] });`;
  const reader = `const { loadRepos } = await import(process.argv[1]);
    let bad = 0; const end = Date.now() + 1500;
    while (Date.now() < end) { try { await loadRepos(); } catch { bad++; } }
    console.log(bad);`;
  const run = (code: string) =>
    new Promise<string>((resolve, reject) =>
      execFile(process.execPath, ["--input-type=module", "-e", code, REPOS_MODULE], { env: { ...process.env, HOME: dir } }, (err, out) =>
        err ? reject(err) : resolve(out.trim())
      )
    );
  const [, badReads] = await Promise.all([run(writer), run(reader)]);
  assert.equal(badReads, "0", "reads that found repos.json cut short");
});

test("the same GitHub repo under another URL spelling is refused as a duplicate", async () => {
  const h = await startHarness(TWO_REPOS);
  try {
    const first = await h.call("flywheel_add_repo", addArgs("https://github.com/o/a", "a"));
    assert.equal(first.isError, false, first.text);
    const addedTwice: string[] = [];
    for (const url of [
      "https://github.com/o/a/",
      "https://github.com/O/A",
      "https://github.com/o/a.git",
      "https://github.com/o/a/tree/main",
      "https://www.github.com/o/a",
    ]) {
      const again = await h.call("flywheel_add_repo", addArgs(url, `a-${url.length}`));
      if (!again.isError || !/already tracked/.test(again.text)) addedTwice.push(url);
    }
    assert.deepEqual(addedTwice, [], "spellings tracked as a second repo");
    assert.equal((await h.readRepos()).repos.length, 1);
  } finally {
    await h.close();
  }
});

test("a GitHub URL with a #fragment or ?query gets a baseline SHA, and a non-GitHub host is refused", async () => {
  const h = await startHarness(TWO_REPOS);
  try {
    const frag = await h.call("flywheel_add_repo", addArgs("https://github.com/o/a#readme", "a"));
    const query = await h.call("flywheel_add_repo", addArgs("https://github.com/o/b?tab=readme-ov-file", "b"));
    const repos = (await h.readRepos()).repos;
    assert.deepEqual([frag.isError, query.isError], [false, false], `${frag.text} | ${query.text} | saved: ${JSON.stringify(repos)}`);
    assert.deepEqual(
      repos.map((r) => [r.url, r.lastCommitSha]),
      [
        ["https://github.com/o/a", "a1"],
        ["https://github.com/o/b", "b1"],
      ]
    );
    const fake = await h.call("flywheel_add_repo", addArgs("https://notgithub.com/o/a", "fake"));
    assert.equal(fake.isError, true, fake.text);
    assert.equal((await h.readRepos()).repos.length, 2);
  } finally {
    await h.close();
  }
});

test("two repos cannot share a name, so remove_repo by name never deletes two", async () => {
  const h = await startHarness(TWO_REPOS);
  try {
    await h.call("flywheel_add_repo", addArgs("https://github.com/o/a", "tools"));
    const second = await h.call("flywheel_add_repo", addArgs("https://github.com/o/b", "tools"));
    assert.equal(second.isError, true, `a second repo named "tools" was added: ${second.text}`);
    await h.call("flywheel_remove_repo", { repo: "tools" });
    assert.equal((await h.readRepos()).repos.length, 0);
  } finally {
    await h.close();
  }
});

test("check_updates with an empty repo name is refused instead of checking every repo", async () => {
  const h = await startHarness(TWO_REPOS);
  try {
    await h.call("flywheel_add_repo", addArgs("https://github.com/o/a", "a"));
    const before = (await h.requests()).length;
    const res = await h.call("flywheel_check_updates", { repo: "" });
    assert.equal(res.isError, true, res.text);
    assert.equal((await h.requests()).length, before, "GitHub was called");
  } finally {
    await h.close();
  }
});

test("with no GITHUB_TOKEN the server still starts: the watchlist works, GitHub tools say the token is missing", async () => {
  // Before, the server exited at start, so the client only saw "Connection closed" and never the reason.
  const h = await startHarness(TWO_REPOS, { GITHUB_TOKEN: undefined });
  try {
    await h.writeRepos({
      repos: ["a", "b"].map((name) => ({ url: `https://github.com/o/${name}`, name, category: "mcp", why: "x", status: "active", addedBy: "human", addedAt: "2026-01-01T00:00:00Z", lastChecked: "2026-01-01T00:00:00Z", lastCommitSha: `${name}0`, checkFrequency: "weekly" })),
    });
    const list = await h.call("flywheel_list_repos");
    assert.equal(list.isError, false, list.text);
    assert.match(list.text, /\[a\]\(https:\/\/github\.com\/o\/a\)/);

    // Each GitHub tool fails once, with the fix in the message, and no repo turns into its own error row.
    const calls: Array<[string, Record<string, unknown>]> = [
      ["flywheel_check_updates", {}],
      ["flywheel_check_updates", { repo: "a" }],
      ["flywheel_get_changes", { repo: "a" }],
      ["flywheel_add_repo", addArgs("https://github.com/o/c", "c")],
      ["flywheel_scout", { queries: ["mcp"] }],
      ["flywheel_search", { query: "mcp" }],
    ];
    for (const [name, args] of calls) {
      const res = await h.call(name, args);
      assert.equal(res.isError, true, `${name}: ${res.text}`);
      assert.equal(res.text.match(/GITHUB_TOKEN is not set/g)?.length, 1, `${name}: ${res.text}`);
    }
    assert.deepEqual(await h.requests(), [], "GitHub was called without a token");

    const saved = await h.readRepos();
    assert.deepEqual(saved.repos.map((r) => [r.name, r.lastCommitSha, r.lastChecked]), [
      ["a", "a0", "2026-01-01T00:00:00Z"],
      ["b", "b0", "2026-01-01T00:00:00Z"],
    ], "a failed check or add changed the watchlist");

    const retire = await h.call("flywheel_retire_repo", { repo: "b", reason: "test" });
    assert.equal(retire.isError, false, retire.text);
  } finally {
    await h.close();
  }
});

test("a repo whose saved SHA no longer compares is not reported as up to date", async () => {
  const h = await startHarness(TWO_REPOS);
  try {
    await h.call("flywheel_add_repo", addArgs("https://github.com/o/a", "a"));
    // Force-push upstream: the saved SHA a1 no longer compares (the stub has no compare for o/a).
    await h.setScenario({ repos: { "o/a": { sha: "a2" }, "o/b": { sha: "b1" } } });
    const all = await h.call("flywheel_check_updates");
    assert.doesNotMatch(all.text, /up to date/, all.text);
    assert.match(all.text, /SHA reset/);

    await h.writeRepos({
      repos: [{ ...(await h.readRepos()).repos[0], lastCommitSha: "a1", lastChecked: "2020-01-01T00:00:00.000Z" }],
    });
    const scout = await h.call("flywheel_scout", { queries: [] });
    assert.doesNotMatch(scout.text, /\+-1 commits/, scout.text);
  } finally {
    await h.close();
  }
});

test("check_updates on one force-pushed repo says the commits were not compared, not \"-1 new commits\"", async () => {
  const h = await startHarness(TWO_REPOS);
  try {
    await h.call("flywheel_add_repo", addArgs("https://github.com/o/a", "a"));
    await h.setScenario({ repos: { "o/a": { sha: "a2" }, "o/b": { sha: "b1" } } });
    const one = await h.call("flywheel_check_updates", { repo: "a" });
    assert.equal(one.isError, false, one.text);
    assert.doesNotMatch(one.text, /-1 new commits/, one.text);
    assert.match(one.text, /not compared/, one.text);
    assert.match(one.text, /SHA reset/, one.text);
  } finally {
    await h.close();
  }
});

test("a commit that lands while check_updates runs is reported, not skipped", async () => {
  const h = await startHarness(TWO_REPOS);
  try {
    await h.call("flywheel_add_repo", addArgs("https://github.com/o/a", "a"));
    const commit = (sha: string) => ({ sha, commit: { message: `msg-${sha}`, author: { date: "2026-12-06T00:00:00Z" } } });
    // GitHub moved a1 -> a2 -> a3; a3 landed after the compare against the branch name was answered.
    await h.setScenario({
      repos: {
        "o/a": {
          sha: "a3",
          compareByHead: {
            main: { ahead_by: 1, commits: [commit("a2")], files: [] },
            a3: { ahead_by: 2, commits: [commit("a2"), commit("a3")], files: [] },
          },
        },
      },
    });
    const res = await h.call("flywheel_check_updates", { repo: "a" });
    const saved = (await h.readRepos()).repos[0].lastCommitSha;
    assert.equal(saved, "a3");
    assert.match(res.text, /msg-a3/, `saved ${saved} but the report never showed it: ${res.text}`);
  } finally {
    await h.close();
  }
});

test("the scout report is dated with the local day, not the UTC day", async () => {
  // 2026-12-06 17:30 in Vancouver is already 2026-12-07 in UTC.
  const h = await startHarness({}, { TZ: "America/Vancouver", FLYWHEEL_TEST_NOW: "2026-12-07T01:30:00Z" });
  try {
    const res = await h.call("flywheel_scout", { queries: [] });
    assert.match(res.text, /Scout Report — 2026-12-06/, res.text);
  } finally {
    await h.close();
  }
});

test("flywheel_search refuses counts that are negative or not whole numbers", async () => {
  const items = Array.from({ length: 5 }, (_, i) => ({
    html_url: `https://github.com/o/r${i}`,
    name: `r${i}`,
    full_name: `o/r${i}`,
    description: null,
    stargazers_count: 1000 + i,
    language: null,
    created_at: "2025-01-01T00:00:00Z",
    pushed_at: "2025-01-01T00:00:00Z",
  }));
  const h = await startHarness({ searchItems: items });
  try {
    const accepted: string[] = [];
    for (const args of [{ maxResults: -1 }, { maxResults: 0 }, { maxResults: 2.5 }, { minStars: 2.5 }, { minStars: -5 }, { minAgeDays: -1 }]) {
      const res = await h.call("flywheel_search", { query: "mcp", ...args });
      const rows = res.text.split("\n").filter((l) => /^\| \d/.test(l)).length;
      if (!res.isError) accepted.push(`${JSON.stringify(args)} -> ${rows} rows`);
    }
    assert.deepEqual(accepted, [], "counts the input check let through");
    const ok = await h.call("flywheel_search", { query: "mcp", maxResults: 2 });
    assert.equal(ok.isError, false, ok.text);
    assert.equal(ok.text.split("\n").filter((l) => l.startsWith("| ") && /^\| \d/.test(l)).length, 2);
  } finally {
    await h.close();
  }
});

test("a pipe or a line break in a repo's text stays inside its row of the list", async () => {
  const h = await startHarness(TWO_REPOS);
  try {
    await h.call("flywheel_add_repo", { url: "https://github.com/o/a", name: "a", category: "mcp", why: "fast | small\nsecond line" });
    await h.call("flywheel_add_repo", { url: "https://github.com/o/b", name: "b", category: "mcp", why: "x" });
    await h.call("flywheel_retire_repo", { repo: "b", reason: "old | slow\nsee a" });
    const text = (await h.call("flywheel_list_repos")).text;
    const lines = text.split("\n");
    const cells = (prefix: string) => (lines.find((l) => l.startsWith(prefix)) ?? "").split(/(?<!\\)\|/).length - 2;
    assert.equal(cells("| [a]("), 5, text);
    assert.equal(cells("| b |"), 3, text);
    assert.ok(lines.every((l) => !l.startsWith("second line") && !l.startsWith("see a")), text);
  } finally {
    await h.close();
  }
});

test("held: a restart keeps the watchlist, and a broken repos.json is reported and left as it was", async () => {
  const h = await startHarness(TWO_REPOS);
  try {
    await h.call("flywheel_add_repo", addArgs("https://github.com/o/a", "a"));
    await h.restart();
    assert.match((await h.call("flywheel_list_repos")).text, /\[a\]\(https:\/\/github\.com\/o\/a\)/);

    // An entry saved by hand without a scheme still checks.
    await h.writeRepos({ repos: [{ url: "github.com/o/b", name: "b", category: "mcp", why: "x", status: "active", addedBy: "human", addedAt: "2026-01-01T00:00:00Z", lastChecked: "2026-01-01T00:00:00Z", lastCommitSha: "b0", checkFrequency: "weekly" }] });
    const old = await h.call("flywheel_check_updates", { repo: "b" });
    assert.equal(old.isError, false, old.text);

    await h.writeRepos('{"repos": [');
    await h.restart();
    const add = await h.call("flywheel_add_repo", addArgs("https://github.com/o/b", "b"));
    assert.equal(add.isError, true);
    assert.match(add.text, /Failed to read/);
    assert.equal(await readFile(join(h.home, ".config", "flywheel", "repos.json"), "utf-8"), '{"repos": [');
  } finally {
    await h.close();
  }
});
