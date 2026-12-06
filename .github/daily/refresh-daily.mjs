import { randomUUID } from "node:crypto";
import { rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const API = "https://hacker-news.firebaseio.com/v0/";
const MAX_AGE_MS = 60 * 60 * 60 * 1000;
const MAX_FUTURE_MS = 5 * 60 * 1000;
const HEADLINE_LIMIT = 48;
const CONCURRENCY = 8;

// Only recommend reviewed games. The linked discussion is context for the exercise.
const rules = [
  {
    scenarioId: "lhopital-rule",
    matches: (title) => /洛必达(?:法则|规则)|\bl[’']?h[oô]pital(?:[’']s)?\s+rule\b/i.test(title),
    reason: "用自拟例题检验什么情况下能用洛必达法则。",
  },
  {
    scenarioId: "simpsons-paradox",
    matches: (title) => /辛普森(?:悖论|佯谬)|\bsimpson(?:[’']s)? paradox\b/i.test(title),
    reason: "用自拟数据算一遍组内、合并比例，看看什么时候会反转。",
  },
  {
    scenarioId: "chart-growth-study",
    matches: (title) => /(?:同比|环比)|\b(?:year|month)[- ](?:on|over)[- ](?:year|month)\b/i.test(title)
      && /\d+\s*[%％]/.test(title) && /(?:解读|理解|比较|增长|下降|上升)|\b(?:growth|increase|decline|fell|rose)\b/i.test(title),
    reason: "用自拟数字练习判断增幅和比较基期。",
  },
];
const blocked = /\b(?:attack(?:s|ed|ing)?|breach(?:es|ed)?|hacks?|hacked|hacking|jailbreak(?:s|ing)?|exploit(?:s|ed|ing)?|vulnerabilit(?:y|ies)|malware|ransomware|violence|murder|suicide|sexual|porn(?:ography)?|war|terror(?:ism|ist)?)\b|攻击|漏洞|越狱|勒索|凶杀|自杀|色情|战争|恐怖袭击/i;

function zhihuUrl(value) {
  try {
    const url = new URL(value);
    const question = ["zhihu.com", "www.zhihu.com"].includes(url.hostname)
      && /^\/question\/\d+(?:\/answer\/\d+)?\/?$/.test(url.pathname);
    const article = url.hostname === "zhuanlan.zhihu.com" && /^\/p\/\d+\/?$/.test(url.pathname);
    return url.protocol === "https:" && !url.username && !url.password && !url.port && (question || article)
      ? `${url.origin}${url.pathname.replace(/\/$/, "")}` : null;
  } catch {
    return null;
  }
}

export function selectDaily(stories, now = Date.now(), source = "hacker-news") {
  if (!Array.isArray(stories) || !Number.isFinite(now)) return [];
  const selected = [];
  const seen = new Set();
  for (const story of stories) {
    if (!story || story.type !== "story" || story.deleted || story.dead ||
      typeof story.title !== "string" || !Number.isFinite(story.time)) continue;
    const url = source === "zhihu" ? zhihuUrl(story.url)
      : Number.isSafeInteger(story.id) && story.id > 0 ? `https://news.ycombinator.com/item?id=${story.id}` : null;
    if (!url) continue;
    const headline = story.title.trim();
    const age = now - story.time * 1000;
    if (headline.length < 5 || headline.length > 240 || /[\u0000-\u001f\u007f<>]/.test(headline) ||
      age > MAX_AGE_MS || age < -MAX_FUTURE_MS || blocked.test(headline)) continue;
    const rule = rules.find((candidate) => !seen.has(candidate.scenarioId) && candidate.matches(headline));
    if (!rule) continue;
    seen.add(rule.scenarioId);
    selected.push({ scenarioId: rule.scenarioId, headline, reason: rule.reason, url });
    if (selected.length === 3) break;
  }
  return selected;
}

export function shanghaiDate(now = Date.now()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date(now));
  const fields = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${fields.year}-${fields.month}-${fields.day}`;
}

async function getJson(url, fetchImpl) {
  const response = await fetchImpl(url, {
    headers: { Accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error(`Hacker News responded with HTTP ${response.status}`);
  return response.json();
}

class ZhihuHotListError extends Error {}

export async function fetchZhihu(secret, fetchImpl = fetch, now = Date.now()) {
  const response = await fetchImpl("https://developer.zhihu.com/api/v1/content/hot_list?Limit=30", {
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      Authorization: `Bearer ${secret}`,
      "X-Request-Timestamp": String(Math.floor(now / 1000)),
    },
    redirect: "error", signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new ZhihuHotListError(`HTTP ${response.status}`);
  const payload = await response.json();
  if (Number.isInteger(payload?.Code) && payload.Code !== 0) throw new ZhihuHotListError(`API code ${payload.Code}`);
  if (payload?.Code !== 0 || !Array.isArray(payload?.Data?.Items)) throw new ZhihuHotListError("unexpected response format");
  return payload.Data.Items.map((item) => ({
    type: "story", title: item?.Title, url: item?.Url, time: Math.floor(now / 1000),
  }));
}

export async function fetchStories(fetchImpl = fetch) {
  const ids = await getJson(`${API}topstories.json`, fetchImpl);
  if (!Array.isArray(ids) || ids.length === 0 || ids.some((id) => !Number.isSafeInteger(id) || id <= 0)) {
    throw new Error("Hacker News returned an invalid top stories list");
  }
  const topIds = [...new Set(ids)].slice(0, HEADLINE_LIMIT);
  if (topIds.length === 0) throw new Error("Hacker News returned no story IDs");
  const stories = [];
  let available = 0;
  for (let start = 0; start < topIds.length; start += CONCURRENCY) {
    const batch = topIds.slice(start, start + CONCURRENCY);
    const results = await Promise.allSettled(batch.map((id) => getJson(`${API}item/${id}.json`, fetchImpl)));
    results.forEach((result, index) => {
      if (result.status !== "fulfilled" || !result.value || result.value.id !== batch[index] ||
        typeof result.value.title !== "string" || !Number.isFinite(result.value.time)) return;
      available++;
      stories.push(result.value);
    });
  }
  if (available < Math.ceil(topIds.length * 0.75)) {
    throw new Error(`Hacker News stories unavailable (${available}/${topIds.length})`);
  }
  return stories;
}

export async function refreshDaily(output, {
  fetchImpl = fetch, now = Date.now(), zhihuSecret = process.env.ZHIHU_ACCESS_SECRET?.trim(), reportFallback,
} = {}) {
  let source = "hacker-news";
  let stories;
  if (zhihuSecret) {
    try {
      stories = await fetchZhihu(zhihuSecret, fetchImpl, now);
      source = "zhihu";
    } catch (error) {
      reportFallback?.(error instanceof ZhihuHotListError ? error.message : "network error or unreadable response");
    }
  } else {
    reportFallback?.("ZHIHU_ACCESS_SECRET is missing");
  }
  if (!stories) stories = await fetchStories(fetchImpl);
  const result = { date: shanghaiDate(now), source, items: selectDaily(stories, now, source) };
  const destination = resolve(output);
  const temporary = join(dirname(destination), `.daily-challenges-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, `${JSON.stringify(result, null, 2)}\n`, { flag: "wx" });
    await rename(temporary, destination);
  } finally {
    await rm(temporary, { force: true });
  }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const result = await refreshDaily(process.argv[2] || "public/daily-challenges.json", {
      reportFallback: (reason) => console.warn(`Using Hacker News fallback: Zhihu hot list unavailable (${reason})`),
    });
    console.log(`Refreshed ${result.date} from ${result.source}: ${result.items.length} matched games`);
  } catch (error) {
    console.error("Daily refresh failed:", error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
