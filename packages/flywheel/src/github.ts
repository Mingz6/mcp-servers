import { parseOwnerRepo } from "./repos.js";

const GITHUB_API = "https://api.github.com";

export const MISSING_TOKEN =
  "GITHUB_TOKEN is not set. Give the flywheel server a token with `public_repo` scope " +
  "(the env of its mcp.json entry, or packages/flywheel/.env for run.sh); see packages/flywheel/README.md.";

// The server starts without a token so the watchlist tools still work; a GitHub call fails here instead.
export function requireGitHubToken(): string {
  const token = process.env.GITHUB_TOKEN;
  if (!token) throw new Error(MISSING_TOKEN);
  return token;
}

function headers(): Record<string, string> {
  return {
    Authorization: `Bearer ${requireGitHubToken()}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "mcp-flywheel/1.0",
  };
}

async function githubFetch(path: string): Promise<unknown> {
  const url = `${GITHUB_API}${path}`;
  const res = await fetch(url, { headers: headers() });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`GitHub API ${res.status}: ${body.slice(0, 200)}`);
  }
  return res.json();
}

export interface RepoInfo {
  default_branch: string;
  stargazers_count: number;
  created_at: string;
  pushed_at: string;
  description: string | null;
  language: string | null;
}

export async function getRepoInfo(repoUrl: string): Promise<RepoInfo> {
  const parsed = parseOwnerRepo(repoUrl);
  if (!parsed) throw new Error(`Invalid GitHub URL: ${repoUrl}`);
  const data = (await githubFetch(`/repos/${parsed.owner}/${parsed.repo}`)) as RepoInfo;
  return data;
}

export interface CompareResult {
  ahead_by: number;
  commits: Array<{
    sha: string;
    commit: { message: string; author: { date: string } };
  }>;
  files: Array<{
    filename: string;
    status: string;
    additions: number;
    deletions: number;
  }>;
}

export async function compareCommits(
  repoUrl: string,
  baseSha: string,
  head?: string
): Promise<CompareResult> {
  const parsed = parseOwnerRepo(repoUrl);
  if (!parsed) throw new Error(`Invalid GitHub URL: ${repoUrl}`);

  const headRef = head ?? (await getRepoInfo(repoUrl)).default_branch;

  const data = (await githubFetch(
    `/repos/${parsed.owner}/${parsed.repo}/compare/${baseSha}...${headRef}`
  )) as CompareResult;
  return data;
}

export async function getLatestSha(repoUrl: string): Promise<string> {
  const parsed = parseOwnerRepo(repoUrl);
  if (!parsed) throw new Error(`Invalid GitHub URL: ${repoUrl}`);

  const info = await getRepoInfo(repoUrl);
  const data = (await githubFetch(
    `/repos/${parsed.owner}/${parsed.repo}/commits/${info.default_branch}`
  )) as { sha: string };
  return data.sha;
}

export interface SearchResult {
  url: string;
  name: string;
  full_name: string;
  description: string | null;
  stars: number;
  language: string | null;
  created_at: string;
  pushed_at: string;
  growthScore: number;
  recentActivity: string;
}

export interface SearchOptions {
  query: string;
  language?: string;
  minStars?: number;
  minAgeDays?: number;
  sort?: "growth-score" | "stars" | "updated";
  maxResults?: number;
}

export async function searchRepos(opts: SearchOptions): Promise<SearchResult[]> {
  const minStars = opts.minStars ?? 50;
  const minAgeDays = opts.minAgeDays ?? 7;
  const maxResults = opts.maxResults ?? 10;

  let q = `${opts.query} stars:>=${minStars}`;
  if (opts.language) q += ` language:${opts.language}`;

  const sortParam = opts.sort === "updated" ? "updated" : "stars";
  const encoded = encodeURIComponent(q);
  const path = `/search/repositories?q=${encoded}&sort=${sortParam}&order=desc&per_page=30`;

  const data = (await githubFetch(path)) as {
    items: Array<{
      html_url: string;
      name: string;
      full_name: string;
      description: string | null;
      stargazers_count: number;
      language: string | null;
      created_at: string;
      pushed_at: string;
    }>;
  };

  const now = Date.now();
  const minAgeMs = minAgeDays * 24 * 60 * 60 * 1000;

  const results: SearchResult[] = data.items
    .filter((item) => {
      const age = now - new Date(item.created_at).getTime();
      return age >= minAgeMs;
    })
    .map((item) => {
      const ageDays = (now - new Date(item.created_at).getTime()) / (24 * 60 * 60 * 1000);
      const growthScore = ageDays > 0 ? item.stargazers_count / ageDays : 0;

      const daysSincePush = (now - new Date(item.pushed_at).getTime()) / (24 * 60 * 60 * 1000);
      let recentActivity: string;
      if (daysSincePush < 1) recentActivity = "active today";
      else if (daysSincePush < 7) recentActivity = `active ${Math.round(daysSincePush)}d ago`;
      else recentActivity = `last push ${Math.round(daysSincePush)}d ago`;

      return {
        url: item.html_url,
        name: item.name,
        full_name: item.full_name,
        description: item.description,
        stars: item.stargazers_count,
        language: item.language,
        created_at: item.created_at,
        pushed_at: item.pushed_at,
        growthScore: Math.round(growthScore * 10) / 10,
        recentActivity,
      };
    });

  if (opts.sort === "growth-score" || !opts.sort) {
    results.sort((a, b) => b.growthScore - a.growthScore);
  }

  return results.slice(0, maxResults);
}

export async function getRecentCommitCount(
  repoUrl: string,
  sinceDays: number = 7
): Promise<number> {
  const parsed = parseOwnerRepo(repoUrl);
  if (!parsed) throw new Error(`Invalid GitHub URL: ${repoUrl}`);

  const since = new Date(Date.now() - sinceDays * 24 * 60 * 60 * 1000).toISOString();
  const data = (await githubFetch(
    `/repos/${parsed.owner}/${parsed.repo}/commits?since=${since}&per_page=1`
  )) as unknown[];

  // GitHub doesn't return total count easily — check headers or use length
  // For simplicity, fetch up to 100 and count
  const commits = (await githubFetch(
    `/repos/${parsed.owner}/${parsed.repo}/commits?since=${since}&per_page=100`
  )) as unknown[];

  return commits.length;
}

export interface UserRepo {
  url: string;
  name: string;
  full_name: string;
  description: string | null;
  stars: number;
  language: string | null;
  pushed_at: string;
  created_at: string;
}

/**
 * Fetch a GitHub user's repos sorted by most recently pushed.
 * Returns repos pushed within the last `sinceDays`.
 */
export async function getUserRepos(
  handle: string,
  sinceDays: number = 30
): Promise<UserRepo[]> {
  const data = (await githubFetch(
    `/users/${handle}/repos?sort=pushed&per_page=30&type=owner`
  )) as Array<{
    html_url: string;
    name: string;
    full_name: string;
    description: string | null;
    stargazers_count: number;
    language: string | null;
    pushed_at: string;
    created_at: string;
    fork: boolean;
  }>;

  const cutoff = Date.now() - sinceDays * 24 * 60 * 60 * 1000;

  return data
    .filter((r) => !r.fork && new Date(r.pushed_at).getTime() > cutoff)
    .map((r) => ({
      url: r.html_url,
      name: r.name,
      full_name: r.full_name,
      description: r.description,
      stars: r.stargazers_count,
      language: r.language,
      pushed_at: r.pushed_at,
      created_at: r.created_at,
    }));
}
