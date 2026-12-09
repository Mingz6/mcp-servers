/**
 * Read-only Discord API client using a USER token.
 *
 * Ported from olivier-motium/discord-user-mcp/src/client.ts (MIT).
 * Hardened changes:
 *   - All write methods (POST/PATCH/DELETE/PUT) REMOVED. This is read-only.
 *   - Conservative rate-limit pacing (250ms between requests, concurrent calls included) so the
 *     traffic pattern stays well under any selfbot-detection heuristic.
 *   - User-Agent matches a real Discord client string, not "DiscordBot".
 *   - Token validated on startup; bad token = process exit.
 */

import type {
    Channel,
    Guild,
    GuildDetailed,
    Message,
    MessageQuery,
    SearchQuery,
    SearchResponse,
    User,
} from "./types.js";

const BASE_URL = "https://discord.com/api/v10";

// Realistic Discord desktop client UA (avoids the obviously-automation default).
const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) discord/0.0.330 Chrome/126.0.6478.234 Electron/30.2.0 Safari/537.36";

const MIN_GAP_MS = 250; // soft pacing between requests
const MAX_ATTEMPTS = 3;
// A longer wait fails the call and says when to retry, instead of holding it for minutes or an hour.
const MAX_RETRY_WAIT_MS = 10_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Body retry_after first (Discord's JSON), then the Retry-After header (Cloudflare's HTML ban page has only that).
async function retryAfterSeconds(res: Response): Promise<number> {
  const body = (await res.json().catch(() => ({}))) as { retry_after?: unknown };
  if (typeof body.retry_after === "number" && body.retry_after >= 0) return body.retry_after;
  const header = res.headers.get("retry-after");
  const seconds = header === null ? NaN : Number(header);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : 1;
}

export class DiscordAPIError extends Error {
  constructor(public status: number, public body: Record<string, unknown>) {
    const msg = (body.message as string) || `HTTP ${status}`;
    super(msg);
    this.name = "DiscordAPIError";
  }
}

export class DiscordUserClient {
  private nextSlotAt = 0;

  constructor(private token: string) {}

  // Takes the next free slot before waiting, so calls made at the same time still go out
  // MIN_GAP_MS apart. performance.now() is monotonic: a wall clock stepping back can't stretch the wait.
  private async pace() {
    const now = performance.now();
    const startAt = Math.max(now, this.nextSlotAt);
    this.nextSlotAt = startAt + MIN_GAP_MS;
    if (startAt > now) await sleep(startAt - now);
  }

  private async get<T>(path: string): Promise<T> {
    let lastStatus = 429;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      await this.pace();
      const res = await fetch(`${BASE_URL}${path}`, {
        method: "GET",
        headers: {
          Authorization: this.token,
          "User-Agent": USER_AGENT,
          Accept: "*/*",
        },
      });

      // 429: rate limited. 202: search index not built yet (Discord docs, Search Guild Messages).
      // Both carry retry_after and no data.
      if (res.status === 429 || res.status === 202) {
        lastStatus = res.status;
        const what = res.status === 429 ? "Rate limited" : "Search index not ready";
        const seconds = await retryAfterSeconds(res);
        if (seconds * 1000 > MAX_RETRY_WAIT_MS) {
          throw new DiscordAPIError(res.status, { message: `${what}: Discord says retry in ${seconds} s` });
        }
        const wait = seconds * 1000 + Math.random() * 200;
        console.error(`[discord-user] ${what.toLowerCase()}, retry in ${Math.round(wait)}ms`);
        await sleep(wait);
        continue;
      }

      if (!res.ok) {
        const error = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        throw new DiscordAPIError(res.status, error);
      }

      if (res.status === 204) return undefined as T;
      return (await res.json()) as T;
    }

    throw new DiscordAPIError(lastStatus, {
      message:
        lastStatus === 202
          ? `Search index still not ready after ${MAX_ATTEMPTS} tries.`
          : `Rate limited after ${MAX_ATTEMPTS} retries.`,
    });
  }

  // ── User ──
  getCurrentUser(): Promise<User> {
    return this.get("/users/@me");
  }
  getUser(userId: string): Promise<User> {
    return this.get(`/users/${userId}`);
  }

  // ── Guilds ──
  getMyGuilds(): Promise<Guild[]> {
    return this.get("/users/@me/guilds?with_counts=true");
  }
  getGuild(guildId: string): Promise<GuildDetailed> {
    return this.get(`/guilds/${guildId}?with_counts=true`);
  }
  getGuildChannels(guildId: string): Promise<Channel[]> {
    return this.get(`/guilds/${guildId}/channels`);
  }

  // ── Channels ──
  getChannel(channelId: string): Promise<Channel> {
    return this.get(`/channels/${channelId}`);
  }

  // ── Messages ──
  getMessages(channelId: string, query: MessageQuery = {}): Promise<Message[]> {
    const params = new URLSearchParams();
    if (query.limit) params.set("limit", String(query.limit));
    if (query.before) params.set("before", query.before);
    if (query.after) params.set("after", query.after);
    if (query.around) params.set("around", query.around);
    const qs = params.toString();
    return this.get(`/channels/${channelId}/messages${qs ? `?${qs}` : ""}`);
  }
  getMessage(channelId: string, messageId: string): Promise<Message> {
    return this.get(`/channels/${channelId}/messages/${messageId}`);
  }
  getPinnedMessages(channelId: string): Promise<Message[]> {
    return this.get(`/channels/${channelId}/pins`);
  }

  // ── Search ──
  searchGuild(guildId: string, query: SearchQuery): Promise<SearchResponse> {
    const params = new URLSearchParams();
    if (query.content) params.set("content", query.content);
    if (query.author_id) params.set("author_id", query.author_id);
    if (query.channel_id) params.set("channel_id", query.channel_id);
    if (query.has) params.set("has", query.has);
    if (query.min_id) params.set("min_id", query.min_id);
    if (query.max_id) params.set("max_id", query.max_id);
    if (query.offset !== undefined) params.set("offset", String(query.offset));
    return this.get(`/guilds/${guildId}/messages/search?${params.toString()}`);
  }

  // ── DMs ──
  getDMChannels(): Promise<Channel[]> {
    return this.get("/users/@me/channels");
  }
}
