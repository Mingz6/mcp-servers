import { randomUUID } from "crypto";
import { mkdir, readFile, rename, rm, writeFile } from "fs/promises";
import { homedir } from "os";
import { join } from "path";

export interface Repo {
  url: string;
  name: string;
  category: string;
  why: string;
  status: "active" | "retired" | "archived";
  addedBy: "human" | "flywheel";
  addedAt: string;
  lastChecked: string;
  lastCommitSha: string;
  checkFrequency: "daily" | "weekly" | "monthly";
  retiredAt?: string;
  replacedBy?: string;
  retireReason?: string;
}

export interface ReposData {
  repos: Repo[];
}

const CONFIG_DIR = join(homedir(), ".config", "flywheel");
const REPOS_FILE = join(CONFIG_DIR, "repos.json");

async function ensureConfigDir(): Promise<void> {
  await mkdir(CONFIG_DIR, { recursive: true });
}

export async function loadRepos(): Promise<ReposData> {
  try {
    const raw = await readFile(REPOS_FILE, "utf-8");
    return JSON.parse(raw) as ReposData;
  } catch (err) {
    // First run: file doesn't exist yet — start with empty list.
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { repos: [] };
    // Anything else (parse error, permission, IO) is a real problem.
    // Returning {repos:[]} here would cause the next saveRepos() to wipe the file.
    throw new Error(
      `Failed to read ${REPOS_FILE}: ${(err as Error).message}. ` +
        `Fix or move the file before adding/removing repos to avoid data loss.`
    );
  }
}

// Write a temp file and rename it over repos.json, so a reader in another process
// never sees a half-written file and a crash mid-write leaves the old list intact.
export async function saveRepos(data: ReposData): Promise<void> {
  await ensureConfigDir();
  const tmp = `${REPOS_FILE}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(data, null, 2), "utf-8");
    await rename(tmp, REPOS_FILE);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}

let pendingUpdate: Promise<unknown> = Promise.resolve();

/**
 * Apply one change to the watchlist. Changes run one at a time in this process and each
 * reads the file fresh, so two tool calls in flight never overwrite each other's edits.
 * Do the GitHub calls before calling this, not inside `change`.
 */
export function updateRepos(change: (data: ReposData) => ReposData): Promise<ReposData> {
  const run = pendingUpdate.then(async () => {
    const next = change(await loadRepos());
    await saveRepos(next);
    return next;
  });
  pendingUpdate = run.catch(() => undefined);
  return run;
}

export function getActiveRepos(data: ReposData): Repo[] {
  return data.repos.filter((r) => r.status === "active");
}

export function getRetiredRepos(data: ReposData): Repo[] {
  return data.repos.filter((r) => r.status === "retired");
}

const GITHUB_HOSTS = new Set(["github.com", "www.github.com"]);

export function parseOwnerRepo(url: string): { owner: string; repo: string } | null {
  let parsed: URL;
  try {
    // A hand-edited repos.json may hold "github.com/owner/repo" with no scheme.
    parsed = new URL(url.includes("://") ? url : `https://${url}`);
  } catch {
    return null;
  }
  if (!GITHUB_HOSTS.has(parsed.hostname)) return null;
  const [owner, repo] = parsed.pathname.split("/").filter(Boolean);
  if (!owner || !repo) return null;
  return { owner, repo: repo.replace(/\.git$/, "") };
}

/** `https://github.com/{owner}/{repo}`, whatever trailing slash, `.git`, subpath, query or fragment the URL had. */
export function canonicalRepoUrl(url: string): string | null {
  const parsed = parseOwnerRepo(url);
  return parsed ? `https://github.com/${parsed.owner}/${parsed.repo}` : null;
}

// GitHub owner and repo names are case-insensitive.
function repoKey(url: string): string | null {
  return canonicalRepoUrl(url)?.toLowerCase() ?? null;
}

// An exact name or URL wins; otherwise any spelling of the same GitHub repo matches.
function findMatches(data: ReposData, nameOrUrl: string): Repo[] {
  const exact = data.repos.filter((r) => r.name === nameOrUrl || r.url === nameOrUrl);
  if (exact.length > 0) return exact;
  const key = repoKey(nameOrUrl);
  return key ? data.repos.filter((r) => repoKey(r.url) === key) : [];
}

export function findRepo(data: ReposData, nameOrUrl: string): Repo | undefined {
  return findMatches(data, nameOrUrl)[0];
}

export function addRepo(
  data: ReposData,
  repo: Omit<Repo, "status" | "addedAt" | "lastChecked" | "lastCommitSha">
): ReposData {
  const key = repoKey(repo.url);
  if (!key) throw new Error(`Invalid GitHub URL: ${repo.url}`);
  const existing = data.repos.find((r) => repoKey(r.url) === key);
  if (existing) throw new Error(`Repo already tracked: ${existing.name} (${existing.url})`);
  const sameName = data.repos.find((r) => r.name === repo.name);
  if (sameName) throw new Error(`Name "${repo.name}" is already used by ${sameName.url}; pick another name`);

  const newRepo: Repo = {
    ...repo,
    status: "active",
    addedAt: new Date().toISOString(),
    lastChecked: new Date().toISOString(),
    lastCommitSha: "",
  };
  return { repos: [...data.repos, newRepo] };
}

export function removeRepo(data: ReposData, nameOrUrl: string): ReposData {
  const matches = findMatches(data, nameOrUrl);
  if (matches.length === 0) throw new Error(`Repo not found: ${nameOrUrl}`);
  if (matches.length > 1) {
    throw new Error(
      `"${nameOrUrl}" matches ${matches.length} repos (${matches.map((r) => r.url).join(", ")}); remove one by its URL`
    );
  }
  return { repos: data.repos.filter((r) => r !== matches[0]) };
}

export function retireRepo(
  data: ReposData,
  nameOrUrl: string,
  replacedBy: string | undefined,
  reason: string
): ReposData {
  const repo = findRepo(data, nameOrUrl);
  if (!repo) throw new Error(`Repo not found: ${nameOrUrl}`);
  if (repo.status === "retired") throw new Error(`Repo already retired: ${repo.name}`);

  const updated: Repo = {
    ...repo,
    status: "retired",
    retiredAt: new Date().toISOString(),
    replacedBy,
    retireReason: reason,
  };

  return {
    repos: data.repos.map((r) => (r.url === repo.url ? updated : r)),
  };
}

export function updateRepoAfterCheck(
  data: ReposData,
  url: string,
  sha: string
): ReposData {
  return {
    repos: data.repos.map((r) =>
      r.url === url
        ? { ...r, lastChecked: new Date().toISOString(), lastCommitSha: sha }
        : r
    ),
  };
}

/** Text for one markdown table cell: a pipe or a line break would start a new cell or row. */
export function tableCell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ");
}

export function formatRepoList(data: ReposData): string {
  const active = getActiveRepos(data);
  const retired = getRetiredRepos(data);

  const lines: string[] = [];

  lines.push(`## Active Repos (${active.length})\n`);
  if (active.length === 0) {
    lines.push("No repos tracked yet.\n");
  } else {
    lines.push("| Name | Category | Frequency | Last Checked | Why |");
    lines.push("|------|----------|-----------|--------------|-----|");
    for (const r of active) {
      const checked = r.lastChecked
        ? new Date(r.lastChecked).toLocaleDateString()
        : "never";
      lines.push(
        `| [${tableCell(r.name)}](${r.url}) | ${tableCell(r.category)} | ${r.checkFrequency} | ${checked} | ${tableCell(r.why.slice(0, 60))} |`
      );
    }
  }

  if (retired.length > 0) {
    lines.push(`\n## Retired (${retired.length})\n`);
    lines.push("| Name | Replaced By | Reason |");
    lines.push("|------|-------------|--------|");
    for (const r of retired) {
      lines.push(
        `| ${tableCell(r.name)} | ${tableCell(r.replacedBy ?? "—")} | ${tableCell(r.retireReason ?? "—")} |`
      );
    }
  }

  return lines.join("\n");
}
