import { randomUUID } from "node:crypto";
import { rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const API = "https://hacker-news.firebaseio.com/v0/";
const MAX_AGE_MS = 60 * 60 * 60 * 1000;
const MAX_FUTURE_MS = 5 * 60 * 1000;
const HEADLINE_LIMIT = 48;
const CONCURRENCY = 8;

// A match recommends an existing independently written game about the same skill.
// It does not claim that the game describes or verifies the linked article.
const rules = [
  {
    scenarioId: "ai-notes",
    matches: (title) => (/\b(?:ais?|llm|chatgpt|language model|generative ai)\b/i.test(title) || /人工智能|智能体/.test(title))
      && (/\b(?:notes?|note-taking|summari[sz](?:e|ing|ation)|study notes?)\b/i.test(title) || /笔记|摘要|总结/.test(title)),
    reason: "练习比较笔记的整理时间、准确性和记忆效果。",
  },
  {
    scenarioId: "agent-lab",
    matches: (title) => (/\b(?:ais?|artificial intelligence|llm|language models?)\b/i.test(title) || /人工智能|智能体/.test(title))
      && (/\b(?:agents?|benchmark(?:s|ing)?|evals?|evaluation(?:s)?)\b/i.test(title) || /智能体|基准测试|评测/.test(title)),
    reason: "练习判断智能体的任务表现、失败记录和人工接管。",
  },
  {
    scenarioId: "read-paper",
    matches: (title) => (/\b(?:paper|scientific stud(?:y|ies)|research paper|researchers?)\b/i.test(title)
      && /\b(?:ai|openai|math(?:ematics|ematical)?|science|scientific|stud(?:y|ies)|research|computer science|physics|biology)\b/i.test(title))
      || (/论文|研究/.test(title) && /人工智能|智能体|数学|科学|物理|生物|实验/.test(title))
      || (/(?:学术|毕业|科研)论文/.test(title) && /研究空白|研究问题|研究方法|研究结论|对照实验|摘要|论证/.test(title)),
    reason: "练习从研究问题、方法和结果中理解一篇论文。",
  },
  {
    scenarioId: "indie-product",
    matches: (title) => /\b(?:solo|indie|independent)\b/i.test(title)
      && /\b(?:founder|developer|product|startup|business|built|build(?:ing)?)\b/i.test(title),
    reason: "练习判断一个人做产品时先验证什么。",
  },
  {
    scenarioId: "read-chart",
    matches: (title) => (/\b(?:chart|graph|statistics|statistical data)\b/i.test(title)
      && /\b(?:misleading|interpreting|interpretation|misread|bias|sample|sample size)\b/i.test(title))
      || (/(?:同比|环比)/.test(title) && /\d+\s*[%％]/.test(title)
        && /(?:如何|怎么)(?:解读|理解|比较)|统计口径|分母|样本量/.test(title)),
    reason: "练习检查图表的样本、比较口径和时间范围。",
  },
  {
    scenarioId: "public-claim",
    matches: (title) => /传闻|网传|流传|辟谣/.test(title) && /误传|原文|原话|核实|查证|求证|出处|断章取义/.test(title),
    reason: "练习把传闻和原始出处分开，核对陈述的时间线。",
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
