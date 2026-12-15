/**
 * Host half of the Journal Reader bundle.
 *
 * Serves same-origin HTTP routes under /jr/api (prefix route, node req/res style):
 *  - GET /jr/api/issues                        magazine index from the awesome-english-ebooks repo
 *  - GET /jr/api/issue?path=<issue dir>        one issue's chapter list (downloads + parses the epub)
 *  - GET /jr/api/chapter?path=<...>&index=N    one chapter's sanitized HTML
 *  - GET /jr/api/audio?ep=NNN                  cogrev episode mp3 (Range-aware same-origin proxy)
 *  - GET /jr/api/explain?text=<...>&mode=...   AI explanation streamed as plain text over ctx.llm
 *  - GET /jr/api/voices                       Edge TTS voice catalogue (neural voices)
 *  - POST /jr/api/speech                      Edge TTS synthesis; streams mp3 + sentence timings
 */
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import { existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

// 模块目录（fileURLToPath 会做 UTF-8 解码；URL.pathname 在用户名/路径含空格或中文时会
// 留下 %20 之类的转义，导致 existsSync / spawn 找不到 speech.py 与 Python）。
const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));

// —— LLM 调用队列 ——
//
// MiniMax 等服务商按 RPM（每分钟请求数）限流，免费账户常常只有 20 RPM。
// 「对照」模式会给每个进入视口的段落各发一次请求，一屏就可能打出去
// 5~8 个并发，瞬间撞上 429 / code 1302（Rate limit reached for requests）。
//
// 这里做两件事：
//   1. 队列：所有 LLM 请求串行（并发上限 1），客户端怎么触发都不会瞬时打爆 RPM。
//   2. 退避重试：429 是暂时性的，等配额窗口滑动一下就好，不该直接失败。
//
// 三个入口（翻译 / 讲解 / 问答）共用这一层。
const LLM_MAX_CONCURRENCY = 1;
const LLM_RETRY_ATTEMPTS = 3;
const LLM_RETRY_DELAYS_MS = [1200, 4000, 10000];

const llmQueue = [];
let llmActive = 0;

/** 是否是限流错误（429 / code 1302 / rate limit 文案）。 */
function isRateLimitError(error) {
	if (!error) return false;
	if (error.code === 429 || error.status === 429) return true;
	if (String(error.code) === '1302') return true;
	const message = String(error.message || '').toLowerCase();
	return message.includes('rate limit')
		|| message.includes('1302')
		|| message.includes('too many requests')
		|| message.includes('请求过于频繁')
		|| message.includes('限流');
}

/**
 * 上游渠道的瞬时断流。免费渠道的中转代理偶尔会在生成中途掐断 SSE：
 * 流提前结束（没有 finish_reason 帧）、连接被重置等。
 * 这类故障是瞬时的，换一次连接重试通常就成功，不该直接把半截译文甩给用户。
 */
function isTransientStreamError(error) {
	if (!error) return false;
	const message = String(error.message || '').toLowerCase();
	return message.includes('stream ended without finish_reason')
		|| message.includes('terminated')
		|| message.includes('econnreset')
		|| message.includes('socket hang up')
		|| message.includes('other side closed')
		|| message.includes('premature close')
		|| message.includes('fetch failed');
}

/**
 * 上游渠道的内容安全过滤（code 1301）。国内渠道对时政、领导人、间谍等
 * 话题审核很严，外刊时政段落常被整段拒绝。这是渠道侧的硬拒绝：
 * 同一渠道重试无效，只能换模型。
 */
function isContentFilterError(error) {
	if (!error) return false;
	const message = String(error.message || '');
	return message.includes('"code":"1301"') || message.includes('\\"code\\":\\"1301\\"')
		|| message.toLowerCase().includes('sensitive content');
}

function contentFilterNote(action) {
	const hint = action === '翻译'
		? '已自动改用谷歌翻译。'
		: '可在 设置 → 模型 里换一个默认模型后重试。';
	return `[${action}失败：这段内容被当前模型渠道的安全过滤拦截（代码 1301，渠道侧审查，重试无效）。${hint}]`;
}

// —— 谷歌翻译兜底 ——
// Google 翻译的免费网页端点没有内容审查，正好兜住国内渠道 1301 拒译的时政段落。
// gtx 接口返回句级对照（译文/原文交替），机器翻译质量对「看懂大意」足够，
// 且完全免费无配额；Host 的 Node 网络栈直连可用（已实测）。
const GOOGLE_TRANS_URL = 'https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=zh-CN&dt=t&q=';
const googleTransCache = new Map();
const GOOGLE_TRANS_TTL_MS = 24 * 60 * 60 * 1000;

/** 谷歌翻译一段英文；返回拼接后的中文译文。失败抛错由调用方决定兜底行为。 */
async function googleTranslate(text, signal) {
	const hit = googleTransCache.get(text);
	if (hit && Date.now() - hit.at < GOOGLE_TRANS_TTL_MS) return hit.value;
	const res = await fetch(GOOGLE_TRANS_URL + encodeURIComponent(text), {
		headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
		signal: signal || AbortSignal.timeout(20000)
	});
	if (!res.ok) throw new Error(`google translate HTTP ${res.status}`);
	const data = await res.json();
	// gtx 响应是 [[译文, 原文, …], …] 的数组；按顺序拼接所有译文段。
	if (!Array.isArray(data) || !Array.isArray(data[0])) throw new Error('google translate: unexpected response');
	const value = data[0]
		.map((row) => (Array.isArray(row) && typeof row[0] === 'string' ? row[0] : ''))
		.join('')
		.trim();
	if (!value) throw new Error('google translate: empty result');
	googleTransCache.set(text, { at: Date.now(), value });
	if (googleTransCache.size > 600) googleTransCache.delete(googleTransCache.keys().next().value);
	return value;
}

/** 把任务放进队列；队列满了就按 FIFO 等前面的腾出位置。 */
function enqueueLlm(task) {
	return new Promise((resolve, reject) => {
		llmQueue.push({ task, resolve, reject });
		pumpLlmQueue();
	});
}

function pumpLlmQueue() {
	while (llmActive < LLM_MAX_CONCURRENCY && llmQueue.length) {
		const entry = llmQueue.shift();
		llmActive += 1;
		Promise.resolve()
			.then(entry.task)
			.then(entry.resolve, entry.reject)
			.finally(() => {
				llmActive -= 1;
				pumpLlmQueue();
			});
	}
}

const llmSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 排队执行一次 LLM 流式请求，遇限流自动退避重试。
 *
 * onChunk 收到每个文本增量；onReasoning 收到思考增量（若有）。
 * onRetry 在每次退避前回调，客户端可以据此提示「限流，等待中」。
 */
async function streamLlm(llm, request_, onChunk, onReasoning, onRetry, shouldAbort) {
	let lastError = null;
	for (let attempt = 0; attempt <= LLM_RETRY_ATTEMPTS; attempt++) {
		if (shouldAbort && shouldAbort()) return { text: '', aborted: true };
		try {
			let acc = '';
			let finish;
			for await (const chunk of llm.stream(request_)) {
				if (shouldAbort && shouldAbort()) return { text: acc, aborted: true };
				if (!chunk) continue;
				if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
					acc += chunk.text;
					onChunk?.(chunk.text);
				} else if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string') {
					onReasoning?.(chunk.text);
				} else if (chunk.type === 'finish') {
					finish = chunk.reason;
				}
			}
			// 上游可能把限流当成一次「正常结束」报回来（finish.kind === 'error'）。
			if (finish && finish.kind === 'error') {
				const failure = finish.failure || {};
				const failureError = Object.assign(
					new Error(failure.message || 'llm request failed'),
					{ code: failure.code, status: failure.status }
				);
				if (isRateLimitError(failureError) || isTransientStreamError(failureError)) {
					lastError = failureError;
					if (attempt < LLM_RETRY_ATTEMPTS) {
						onRetry?.(attempt + 1, LLM_RETRY_DELAYS_MS[attempt], failureError);
						await llmSleep(LLM_RETRY_DELAYS_MS[attempt]);
						continue;
					}
				}
				return { text: acc, finish, error: failureError };
			}
			return { text: acc, finish };
		} catch (error) {
			lastError = error;
			if ((!isRateLimitError(error) && !isTransientStreamError(error)) || attempt >= LLM_RETRY_ATTEMPTS) throw error;
			onRetry?.(attempt + 1, LLM_RETRY_DELAYS_MS[attempt], error);
			await llmSleep(LLM_RETRY_DELAYS_MS[attempt]);
		}
	}
	throw lastError || new Error('llm request failed');
}

// —— 数据源 ——
// 一份刊物可以来自不同仓库：hehonghui 的合集仓库覆盖广，
// Monkfishare 用爬虫维护、一刊一仓库，目录结构也不同（<刊>/<年>/<期号>/）。
// source 描述去哪里取、prefix 描述仓库里的路径前缀，
// issuePattern 把仓库里的期号目录名翻译成插件内部统一的 YYYY-MM-DD。
//
// 期号目录名的形态不止一种：
//   01_economist/te_2026.11.07   周刊，精确到日
//   TM/2026/2026-11-09            双周刊，精确到日
//   SA/2026/2026-11               月刊，只有年月
// 所以 issuePattern 允许缺日期段，缺的那位补 01。
const SOURCES = [
	{
		id: 'hehonghui',
		owner: 'hehonghui',
		repo: 'awesome-english-ebooks',
		branch: 'master',
		prefix: '',
		// hehonghui: 01_economist/te_2026.11.07
		issuePattern: /^(?:[A-Za-z0-9]+_)?(\d{4})\.(\d{2})\.(\d{2})$/
	},
	{
		id: 'monkfishare-time',
		owner: 'Monkfishare',
		repo: 'TIME_magazine',
		branch: 'main',
		prefix: 'TM',
		// Monkfishare: TM/2026/2026-11-09
		issuePattern: /^(\d{4})-(\d{2})-(\d{2})$/
	},
	{
		id: 'monkfishare-sa',
		owner: 'Monkfishare',
		repo: 'Scientific_American',
		branch: 'main',
		prefix: 'SA',
		// Monkfishare: SA/2026/2026-11（月刊，只有年月）
		issuePattern: /^(\d{4})-(\d{2})$/
	}
];

const MAGAZINES = [
	{ key: '01_economist', title: 'The Economist', zh: '经济学人', cadence: 'weekly', color: '#e3120b', source: 'hehonghui' },
	{ key: '02_new_yorker', title: 'The New Yorker', zh: '纽约客', cadence: 'weekly', color: '#1f2937', source: 'hehonghui' },
	{ key: '04_atlantic', title: 'The Atlantic', zh: '大西洋月刊', cadence: 'monthly', color: '#1d4ed8', source: 'hehonghui' },
	{ key: '05_wired', title: 'WIRED', zh: '连线', cadence: 'monthly', color: '#b45309', source: 'hehonghui' },
	{ key: '06_time', title: 'TIME', zh: '时代周刊', cadence: 'biweekly', color: '#c8102e', source: 'monkfishare-time' },
	{ key: '07_scientific_american', title: 'Scientific American', zh: '科学美国人', cadence: 'monthly', color: '#0f7b6c', source: 'monkfishare-sa' },
	{ key: '08_cogrev', title: 'Cognitive Revolution', zh: '认知革命·播客精读', cadence: 'weekly', color: '#6d28d9', source: 'cogrev' }
];

// —— Cognitive Revolution 中文精读（cogrev.qiaomu.ai）——
//
// 数据来自站长的 MIT 开源仓库 joeseesun/cogrev-cn：
//   data/cogrev/episodes.json   全部期数的元数据（英文标题、日期、时长、mp3 直链、官方链接）
//   data/cogrev/zh/NNN.html     每期一篇的中文精读 HTML 片段（h2/p/strong/ul/blockquote）
// 音频 MP3 来自官方播客 RSS（Megaphone 托管），插件经 /jr/api/audio 同源代理播放。
//
// 期号编号 NNN 与节目序号一致（001 = 第 1 期）。episodes.json 按最新在前排列，
// 按日期升序排回后 index+1 就是编号；sitemap.xml 里每期文件名（396-ai-…-18abde.html）
// 提供更可靠的对照：用标题 slug 前缀匹配拿确切编号，并得到站内单集页链接。
const COGREV_MAG_KEY = '08_cogrev';
const COGREV_REPO = { owner: 'joeseesun', repo: 'cogrev-cn', branch: 'main', dataPath: 'data/cogrev' };
const COGREV_SITE = 'https://cogrev.qiaomu.ai';
const COGREV_TTL_MS = 30 * 60 * 1000;
const COGREV_CH_TTL_MS = 60 * 60 * 1000;
// 上游尚未发布的章节：内存里只短暂记住，不落盘——发布后刷新即可看到。
const COGREV_PENDING_TTL_MS = 60 * 1000;
const cogrevCache = { at: 0, data: null, inflight: null };
const cogrevChapterCache = new Map();

// 仓库里期号目录名的形态：2026.11.07 / 2026-11-09 / 2026-11（只有年月）。
const ISSUE_DIR_RE = /^(?:[A-Za-z0-9]+_)?(\d{4})[.\-](\d{2})(?:[.\-](\d{2}))?$/;
const YEAR_DIR_RE = /^\d{4}$/;
const SLUG_TITLE_RE = /^\S+\.\d{4}\.\d{2}\.\d{2}$/;
const LISTING_TTL_MS = 10 * 60 * 1000;
const MAX_EXPLAIN_CHARS = 2000;

function sourceById(id) {
	return SOURCES.find((s) => s.id === id) || SOURCES[0];
}

/**
 * 把期号目录名解析成统一的 YYYY-MM-DD。
 * 月刊只有年月（2026-11），日期位补 01。
 */
function issueDate(match) {
	if (!match) return null;
	const year = match[1];
	const month = match[2];
	const day = match[3] || '01';
	return `${year}-${month}-${day}`;
}

const listingCache = new Map();
const parsedCache = new Map();
const inflight = new Map();
const transCache = new Map();
// 逻辑路径 → 仓库真实路径。解析期号树时建立，避免猜目录名（te_ 这类前缀无法枚举）。
const issuePathMap = new Map();
const cacheDir = path.join(os.tmpdir(), 'dsh-journal-reader');
// Persistent app-state file (chats archive, saved marks, reading progress, settings).
// DSH_PROFILE_DIR is NOT set in the app process, so locate the profile from this package's own
// path: <profile>/node_modules/@local/journal-reader/index.js → walk up to the profile root.
// Falls back to the dsh home if the walk fails.
function resolveProfileDir() {
	const candidates = [];
	if (process.env.DSH_PROFILE_DIR) candidates.push(process.env.DSH_PROFILE_DIR);
	let dir = MODULE_DIR;
	for (let i = 0; i < 6; i++) {
		const parent = path.dirname(dir);
		if (path.basename(dir) === 'node_modules' || parent === dir) {
			if (path.basename(dir) === 'node_modules') candidates.push(path.dirname(dir));
			break;
		}
		dir = parent;
	}
	for (const c of candidates) {
		try { if (existsSync(path.join(c, 'package.json')) && existsSync(path.join(c, 'node_modules'))) return c; } catch {}
	}
	try { return path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'profiles', 'desktop'); } catch {}
	return os.homedir();
}

// The tmp cache dir is proven writable by the app (epub/pdf caches live there); the profile
// dir failed writeState inside the app for unknown reasons (ACL fine, no lock — likely a
// filesystem filter driver interfering). Same persistence semantics, different location.
const stateFile = path.join(cacheDir, 'journal-reader-state.json');
const profileStateFile = path.join(resolveProfileDir(), 'journal-reader-state.json');
function initStateFile() {
	// One-time migration: if an older version left state in the profile location, carry it over.
	// 注意 fs 是 node:fs/promises，没有 existsSync/copyFileSync；必须用 fsSync。
	try {
		if (!fsSync.existsSync(stateFile) && fsSync.existsSync(profileStateFile)) {
			fsSync.copyFileSync(profileStateFile, stateFile);
		}
	} catch {}
}
try { fsSync.mkdirSync(cacheDir, { recursive: true }); } catch {}
initStateFile();
let lastWriteError = null;
const MODEL_INFO_CACHE_MS = 10 * 60 * 1000;

let LIBRARY_DIR = path.join(os.homedir(), 'Downloads', 'EnglishJournals');

function sanitizeFileName(name) {
	return String(name).replace(/[\\/:*?"<>|]+/g, '_').trim();
}

function libraryPathFor(magTitle, date) {
	const folder = path.join(LIBRARY_DIR, sanitizeFileName(magTitle));
	return path.join(folder, `${sanitizeFileName(magTitle)} ${date}.epub`);
}

function magForPath(issuePath) {
	const prefix = issuePath.split('/')[0];
	return MAGAZINES.find((mag) => mag.key === prefix) || null;
}

/** Ensure the issue's epub exists in the local library folder; returns the absolute saved path. */
async function saveToLibrary(issuePath) {
	const resolved = resolveIssuePath(issuePath);
	if (!resolved) throw new Error(`unknown magazine for path: ${issuePath}`);
	const { mag, source, date, candidates, logical } = resolved;
	let epubFile = null;
	let usedPath = null;
	for (const candidate of candidates) {
		try {
			const rows = await cachedListing(candidate, false, undefined, source);
			const found = rows.find((row) => row.type === 'file' && /\.epub$/i.test(row.name));
			if (found) { epubFile = found; usedPath = candidate; break; }
		} catch {}
	}
	if (!epubFile) throw new Error('this issue has no epub file');
	const buffer = await loadEpub(logical, usedPath, epubFile.name, source);
	const target = libraryPathFor(mag.title, date);
	await fs.mkdir(path.dirname(target), { recursive: true });
	await fs.writeFile(target, buffer);
	return target;
}

async function handleRead(ctx, url, req, res) {
	if (isCrossSiteRequest(req)) return fail(res, 'cross-site request blocked', 403);
	const issuePath = url.searchParams.get('path');
	if (!issuePath || issuePath.includes('..') || !/^[0-9a-z_]+(?:\/[0-9a-z_.:-]+){1,3}$/i.test(issuePath)) return fail(res, 'invalid issue path', 400);
	if (issuePath.startsWith(`${COGREV_MAG_KEY}/`)) return fail(res, 'podcast episodes have no epub to save', 400);
	try {
		const file = await saveToLibrary(issuePath);
		sendJson(res, 200, { saved: true, file });
	} catch (error) {
		fail(res, error.message || error, 500);
	}
}

// —— Persistent app state (origin-independent storage for chats/saved/progress/settings) ——
let stateWriteTimer = null;

function readState() {
	try {
		return JSON.parse(fsSync.readFileSync(stateFile, 'utf8'));
	} catch {
		return {};
	}
}

function writeState(state) {
	try {
		const body = JSON.stringify(state, null, 2);
		const tmp = `${stateFile}.tmp`;
		try {
			fsSync.writeFileSync(tmp, body);
			fsSync.renameSync(tmp, stateFile);
		} catch {
			// rename 在某些文件系统上可能失败，退回直接覆盖写。
			try { fsSync.unlinkSync(tmp); } catch {}
			fsSync.writeFileSync(stateFile, body);
		}
		return true;
	} catch (error) {
		lastWriteError = String((error && error.code) || (error && error.message) || error);
		console.error('[journal-reader] state write failed:', lastWriteError);
		return false;
	}
}

/** Merge one top-level key into the state file with a short debounce to coalesce rapid writes. */
function mergeState(key, value) {
	const state = readState();
	state[key] = value;
	if (stateWriteTimer) clearTimeout(stateWriteTimer);
	// Write immediately; the debounce only re-writes the SAME snapshot (never a fresh readState,
	// which would clobber concurrent writes from another fiber generation with stale data).
	const ok = writeState(state);
	stateWriteTimer = setTimeout(() => writeState(state), 400);
	return ok;
}

function isCrossSiteRequest(req) {
	const site = String((req.headers && req.headers['sec-fetch-site']) || '').toLowerCase();
	return Boolean(site) && site !== 'same-origin' && site !== 'none';
}

async function handleState(ctx, req, res) {
	if (isCrossSiteRequest(req)) return fail(res, 'cross-site request blocked', 403);
	if (req.method === 'GET') {
		const url = new URL(String(req.url), 'http://localhost');
		const key = url.searchParams.get('key') || '';
		if (!/^[a-z_.]+$/i.test(key)) return fail(res, 'invalid state key', 400);
		const state = readState();
		sendJson(res, 200, { value: state[key] ?? null });
		return;
	}
	if (req.method === 'POST') {
		let body;
		try {
			body = JSON.parse(await readBody(req, 5 * 1024 * 1024));
		} catch {
			return fail(res, 'invalid JSON body', 400);
		}
		const key = typeof body.key === 'string' && /^[a-z_.]+$/i.test(body.key) ? body.key : '';
		if (!key) return fail(res, 'invalid state key', 400);
		if (body.value === undefined || body.value === null) {
			const state = readState();
			delete state[key];
			if (!writeState(state)) return fail(res, `state write failed: ${lastWriteError || 'unknown'}`, 500);
		} else {
			if (!mergeState(key, body.value)) return fail(res, `state write failed: ${lastWriteError || 'unknown'}`, 500);
		}
		sendJson(res, 200, { ok: true });
		return;
	}
	res.statusCode = 405;
	res.setHeader('allow', 'GET, POST');
	res.end();
}

function sendJson(res, status, value) {
	const body = JSON.stringify(value);
	res.statusCode = status;
	res.setHeader('content-type', 'application/json; charset=utf-8');
	res.setHeader('cache-control', 'no-store');
	res.end(body);
}
function fail(res, message, status = 500, extra) {
	sendJson(res, status, { error: String(message), ...(extra || {}) });
}

const GH_RETRY_STATUS = new Set([502, 503, 504]);

/** 可被 AbortSignal 打断的等待：正常结束会移除 abort 监听，避免监听器累积泄漏。 */
function waitWithSignal(ms, signal) {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) { reject(new Error('aborted')); return; }
		const onAbort = () => { clearTimeout(timer); reject(new Error('aborted')); };
		const timer = setTimeout(() => {
			signal?.removeEventListener('abort', onAbort);
			resolve();
		}, ms);
		signal?.addEventListener('abort', onAbort, { once: true });
	});
}

/**
 * Whole-repo tree in ONE request (recursive): every magazine/issue directory at once.
 * A 304 (unchanged) costs nothing against the rate limit, so refreshes are quota-free.
 * Replaces the previous 8+ /contents calls per shelf load.
 * Auth: when the user has the GitHub CLI logged in, its token lifts the rate limit
 * from 60 to 5000 requests/hour; the token is read at request time, never stored.
 */
let ghTokenCache = { at: 0, token: null };

function ghExe() {
	const candidates = [
		process.env.GH_PATH || null,
		'C:/Program Files/GitHub CLI/gh.exe',
		'C:/Program Files (x86)/GitHub CLI/gh.exe'
	].filter(Boolean);
	for (const c of candidates) {
		try { if (existsSync(c)) return c; } catch {}
	}
	return 'gh';
}

async function ghToken() {
	if (Date.now() - ghTokenCache.at < 10 * 60 * 1000) return ghTokenCache.token;
	ghTokenCache = { at: Date.now(), token: null };
	// 先看环境变量：Electron 宿主里 spawn gh.exe 可能失败（PATH/权限），
	// 而用户往往已经在 shell 里 export 过 token。
	for (const key of ['GH_TOKEN', 'GITHUB_TOKEN']) {
		const value = String(process.env[key] || '').trim();
		if (/^gh[pousr]_/.test(value) || (value.length >= 30 && !/\s/.test(value))) {
			ghTokenCache.token = value;
			return value;
		}
	}
	try {
		const { execFile } = await import('node:child_process');
		const { promisify } = await import('node:util');
		const { stdout } = await promisify(execFile)(ghExe(), ['auth', 'token', '--hostname', 'github.com'], { timeout: 8000, windowsHide: true, encoding: 'utf8' });
		const token = String(stdout).trim();
		if (/^gh[pousr]_/.test(token) || (token.length >= 30 && !/\s/.test(token))) ghTokenCache.token = token;
	} catch {}
	return ghTokenCache.token;
}

/**
 * 请求 GitHub API，未认证只有 60 次/小时（很容易撞满），
 * 带 token 是 5000 次/小时。所以：先按现有 header 请求，撞到 403 限流时
 * 再取 token 带认证重试一次。
 */
async function githubApiFetch(api, headers, signal) {
	const res = await fetch(api, { signal, headers });
	if (res.status !== 403) return res;
	const body = await res.clone().text().catch(() => '');
	if (!/rate limit/i.test(body) && !/rate_limit_exceeded/i.test(body)) return res;
	const token = await ghToken();
	if (!token || headers.authorization) return res;
	// 带认证重试。
	return fetch(api, { signal, headers: { ...headers, authorization: `Bearer ${token}` } });
}

/**
 * 403 的说明要区分两种情况：带 token 却被限流（5000/小时也用完了），
 * 和根本没带 token（未认证的 60 次/小时，很容易撞上）。
 */
function rateLimitMessage(token) {
	if (token) {
		return 'GitHub API rate limit reached (authenticated 5000 requests/hour); try again later';
	}
	return 'GitHub API rate limit reached (unauthenticated 60 requests/hour). '
		+ 'Sign in with the GitHub CLI (gh auth login) so the plugin can use a higher limit.';
}

async function fetchIssueTree(signal, source) {
	const api = `https://api.github.com/repos/${source.owner}/${source.repo}/git/trees/${source.branch}?recursive=1`;
	const state = readState();
	const saved = (state.trees || {})[source.id] || null;
	const headers = {
		accept: 'application/vnd.github+json',
		'user-agent': 'dsh-journal-reader-plugin (+https://github.com/hehonghui/awesome-english-ebooks)'
	};
	const token = await ghToken();
	if (token) headers.authorization = `Bearer ${token}`;
	if (saved && saved.etag) headers['if-none-match'] = saved.etag;
	for (let attempt = 0; ; attempt++) {
		const res = await githubApiFetch(api, headers, signal);
		if (res.status === 304 && saved) return saved.data;
		if (res.ok) {
			const data = await res.json();
			const trees = { ...(state.trees || {}) };
			trees[source.id] = { at: Date.now(), etag: res.headers.get('etag') || null, data };
			mergeState('trees', trees);
			return data;
		}
		if (res.status === 403) throw new Error(rateLimitMessage(headers.authorization));
		if (GH_RETRY_STATUS.has(res.status) && attempt < 2) {
			await waitWithSignal(1200 * (attempt + 1), signal);
			continue;
		}
		throw new Error(`GitHub API HTTP ${res.status}`);
	}
}

/**
 * Build the magazines/issues structure from one recursive tree response.
 * 只挑属于该 source 的刊物；期号目录名按 source.issuePattern 解析。
 *
 * 仓库里的顶层目录名不一定等于刊物的 key：
 *   hehonghui   01_economist/te_2026.11.07   （顶层 = key）
 *   monkfishare TM/2026/2026-11-09          （顶层 = source.prefix）
 * 所以先用 prefix/key 两种方式去找刊物，再取期号目录。
 */
function issuesFromTree(treeData, source) {
	const mags = MAGAZINES.filter((m) => m.source === source.id);
	const byMag = new Map(mags.map((m) => [m.key, []]));
	// 顶层目录名 → 刊物 key
	const dirToMag = new Map();
	for (const m of mags) {
		dirToMag.set(m.key, m.key);
		if (source.prefix) dirToMag.set(source.prefix, m.key);
	}
	for (const node of treeData.tree || []) {
		if (node.type !== 'tree') continue;
		const parts = node.path.split('/');
		if (parts.length < 2 || parts.length > 3) continue;
		const magKey = dirToMag.get(parts[0]);
		if (!magKey) continue;
		const last = parts[parts.length - 1];
		const match = source.issuePattern.exec(last) || ISSUE_DIR_RE.exec(last);
		if (!match) continue;
		// 中间层若是年份目录，跳过它。
		if (parts.length === 3 && !YEAR_DIR_RE.test(parts[1])) continue;
		const date = issueDate(match);
		if (!date) continue;
		byMag.get(magKey).push({
			dir: last,
			path: node.path,
			// 客户端用统一的逻辑路径，仓库原始路径另存（下载时要用）。
			logicalPath: `${magKey}/${date}`,
			date
		});
		// 记下「逻辑路径 → 仓库路径」，后面解析章节时直接查表拿真实目录名。
		issuePathMap.set(`${magKey}/${date}`, node.path);
	}
	return mags.map((mag) => {
		const issues = (byMag.get(mag.key) || []).sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
		return {
			...mag,
			issues,
			latest: issues[0] ?? null,
			error: null,
			// 客户端用它拼「GitHub 原页」链接。
			repo: { owner: source.owner, repo: source.repo, branch: source.branch }
		};
	});
}

async function ghContents(query, signal, source) {
	const src = source || SOURCES[0];
	const api = `https://api.github.com/repos/${src.owner}/${src.repo}/contents/${query.split('/').map(encodeURIComponent).join('/')}?ref=${src.branch}`;
	const cached = listingCache.get(query);
	const headers = {
		accept: 'application/vnd.github+json',
		'user-agent': 'dsh-journal-reader-plugin (+https://github.com/hehonghui/awesome-english-ebooks)'
	};
	// 同样要带 token：contents API 与 trees API 各有各的限额，
	// 漏掉认证就会撞上未认证的 60 次/小时。
	const token = await ghToken();
	if (token) headers.authorization = `Bearer ${token}`;
	if (cached && cached.etag) headers['if-none-match'] = cached.etag;
	for (let attempt = 0; ; attempt++) {
		const res = await fetch(api, { signal, headers });
		if (res.ok) {
			const etag = res.headers.get('etag') || null;
			const data = await res.json();
			return { data, etag };
		}
		if (res.status === 304 && cached) return { data: cached.data, etag: cached.etag };
		if (res.status === 403) throw new Error(rateLimitMessage(token));
		if (GH_RETRY_STATUS.has(res.status) && attempt < 2) {
			await waitWithSignal(1200 * (attempt + 1), signal);
			continue;
		}
		throw new Error(`GitHub API HTTP ${res.status}`);
	}
}

async function cachedListing(dirPath, force, signal, source) {
	const hit = listingCache.get(dirPath);
	if (!force && hit && Date.now() - hit.at < LISTING_TTL_MS) return hit.data;
	const pending = inflight.get(dirPath);
	if (pending && !force) return pending;
	let task;
	task = (async () => {
		try {
			// Persisted cache (survives restarts): fall back to it when quota is exhausted.
			const state = readState();
			const saved = (state.listings || {})[dirPath];
			if (!hit && !force && saved && Date.now() - saved.at < LISTING_TTL_MS * 6) {
				listingCache.set(dirPath, { at: saved.at, data: saved.data, etag: saved.etag || null });
				return saved.data;
			}
			const { data, etag } = await ghContents(dirPath, signal, source);
			listingCache.set(dirPath, { at: Date.now(), data, etag });
			const listings = (readState().listings || {});
			listings[dirPath] = { at: Date.now(), data, etag };
			mergeState('listings', listings);
			return data;
		} catch (error) {
			// Quota exhausted but we have ANY persisted copy: serve it rather than failing.
			if (!hit) {
				const state = readState();
				const saved = (state.listings || {})[dirPath];
				if (saved) {
					listingCache.set(dirPath, { at: saved.at, data: saved.data, etag: saved.etag || null });
					return saved.data;
				}
			}
			throw error;
		} finally {
			// 强制刷新会覆盖 inflight 条目；旧任务收尾时不能把新任务删掉。
			if (inflight.get(dirPath) === task) inflight.delete(dirPath);
		}
	})();
	inflight.set(dirPath, task);
	return task;
}

function rawUrl(source, ...segments) {
	return `https://raw.githubusercontent.com/${source.owner}/${source.repo}/${source.branch}/${segments.map(encodeURIComponent).join('/')}`;
}

// —— raw 内容下载的多通道回退 ——
//
// raw.githubusercontent.com 在国内网络经常被直接重置（ECONNRESET / fetch failed），
// 而期刊的 epub、播客的精读 HTML 都要从这里下载。api.github.com（期刊树/目录）
// 通常可达，死的是 raw。这里按顺序试四条通道，网络错误才换下一条：
//   1. 原站
//   2. gcore.jsdelivr.net（jsDelivr 的 Gcore 国内节点，@分支 格式）
//   3. gh-proxy.com 前缀代理
//   4. ghproxy.net 前缀代理
// 404 不换通道：镜像间内容一致，404 说明文件真的不存在。
const RAW_GH_RE = /^https:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/([^/]+)\/(.+)$/;
// 单通道预算要装得下整本 epub（5~20MB）经代理慢速下载；网络被重置的失败
// 是瞬时的，这个超时只对「接受连接但传不动」的病态镜像生效。
const RAW_MIRROR_TIMEOUT_MS = 60000;

async function rawGithubFetch(url, options = {}) {
	if (!RAW_GH_RE.test(url)) return fetch(url, options);
	const match = RAW_GH_RE.exec(url);
	const [, owner, repo, branch, filePath] = match;
	const candidates = [
		url,
		`https://gcore.jsdelivr.net/gh/${owner}/${repo}@${branch}/${filePath}`,
		`https://gh-proxy.org/${url}`,
		`https://gh-proxy.com/${url}`,
		`https://ghproxy.net/${url}`
	];
	let lastError = null;
	let lastResponse = null;
	for (const candidate of candidates) {
		if (options.signal?.aborted) break;
		try {
			const res = await fetch(candidate, {
				...options,
				signal: options.signal || AbortSignal.timeout(RAW_MIRROR_TIMEOUT_MS)
			});
			// 404 是文件/权限层面的事实，镜像间内容一致，原样返回给调用方处理
			// （有的调用点依赖 404 响应做「未发布」判定）。
			if (res.ok || res.status === 404) return res;
			// 403/429 是通道的频控或临时拒绝（GitHub raw 对 IP 限频、公共代理
			// 免费额度都是这个形态），网络抖动下原站也会间歇性 403——这类和
			// 5xx 一样换下一条通道，不把单次拒绝当最终答案。
			// requireOk 时连 4xx 也当「通道拒绝」继续换通道（分块续传用）。
			if (res.status === 403 || res.status === 429 || res.status >= 500 || options.requireOk) {
				lastResponse = res;
				lastError = new Error(`HTTP ${res.status}`);
				continue;
			}
			// 其余 4xx（401 等）按最终结果返回。
			return res;
		} catch (error) {
			if (options.signal?.aborted) break;
			lastError = error;
		}
	}
	return lastResponse || (() => { throw lastError || new Error('all raw mirrors failed'); })();
}

/**
 * 把客户端传来的逻辑期号路径解析成「去哪个仓库取、仓库里的路径是什么」。
 *
 * 客户端只认统一的 `<magKey>/<YYYY-MM-DD>`（如 06_time/2026-11-09），
 * 而仓库里的目录名五花八门：
 *   hehonghui   01_economist/te_2026.11.07   ← 带刊名缩写前缀
 *   monkfishare TM/2026/2026-11-09          ← 多一层年份
 * 靠猜候选路径不可靠（te_ 这类前缀没法枚举），
 * 所以以 tree 里读到的真实路径为准：issuePathMap 在解析期号树时建立
 * 「逻辑路径 → 仓库路径」的映射，这里直接查表。
 */
function resolveIssuePath(issuePath) {
	const parts = String(issuePath || '').split('/');
	const mag = MAGAZINES.find((m) => m.key === parts[0]);
	if (!mag) return null;
	const source = sourceById(mag.source);
	const raw = parts[1] || '';
	// 期号目录名可能是 te_2026.11.07 / 2026-11-09 / 2026-11。
	const match = ISSUE_DIR_RE.exec(raw);
	const date = issueDate(match) || raw.replace(/-/g, '.');
	const logical = `${mag.key}/${date}`;

	// 优先用 tree 里记下的真实仓库路径。
	const known = issuePathMap.get(logical);
	const candidates = [];
	if (known) candidates.push(known);
	// 兜底：按常见形态猜。
	if (source.prefix) {
		const year = date.slice(0, 4);
		const month = date.slice(5, 7);
		candidates.push(`${source.prefix}/${year}/${date}`);
		candidates.push(`${source.prefix}/${year}/${month}`);          // 月刊：只有年月
		candidates.push(`${source.prefix}/${year}/${date.replace(/-/g, '.')}`);
	}
	if (raw && raw !== date) candidates.push(`${mag.key}/${raw}`);
	candidates.push(`${mag.key}/${date.replace(/-/g, '.')}`);
	candidates.push(`${mag.key}/${date}`);
	return { mag, source, date, logical, candidates };
}

// —— cogrev 数据层 ——

function cogrevCacheFile() {
	return path.join(cacheDir, 'cogrev-data.json');
}

/** 拉取 episodes.json + 站点 sitemap（磁盘缓存；网络失败回退上一份缓存）。 */
async function loadCogrevData() {
	if (cogrevCache.data && Date.now() - cogrevCache.at < COGREV_TTL_MS) return cogrevCache.data;
	if (cogrevCache.inflight) return cogrevCache.inflight;
	const task = (async () => {
		try {
			await fs.mkdir(cacheDir, { recursive: true });
			// episodes.json 是 JSON 元数据（不是二进制大文件），用 api.github.com 取更稳
			// ——它解析到亚洲节点，而 raw.githubusercontent 在国内常被重置。
			const apiUrl = `https://api.github.com/repos/${COGREV_REPO.owner}/${COGREV_REPO.repo}/contents/${COGREV_REPO.dataPath}/episodes.json?ref=${COGREV_REPO.branch}`;
			const rawUrl = `https://raw.githubusercontent.com/${COGREV_REPO.owner}/${COGREV_REPO.repo}/${COGREV_REPO.branch}/${COGREV_REPO.dataPath}/episodes.json`;
			const [episodesRes, sitemapRes] = await Promise.all([
				fetch(apiUrl, {
					headers: { accept: 'application/vnd.github.raw', 'user-agent': 'dsh-journal-reader-plugin' },
					signal: AbortSignal.timeout(25000)
				}).catch(() => null),
				// sitemap 只是锦上添花（编号校验 + 站内链接），失败不阻塞。
				fetch(`${COGREV_SITE}/sitemap.xml`, { headers: { 'user-agent': 'dsh-journal-reader-plugin' }, signal: AbortSignal.timeout(15000) }).catch(() => null)
			]);
			let episodesText = null;
			if (episodesRes && episodesRes.ok) episodesText = await episodesRes.text();
			if (!episodesText) {
				// api 不行就换 raw（含镜像链）。
				const res = await rawGithubFetch(rawUrl, { headers: { 'user-agent': 'dsh-journal-reader-plugin' } });
				if (!res.ok) throw new Error(`cogrev episodes.json HTTP ${res.status}`);
				episodesText = await res.text();
			}
			const data = JSON.parse(episodesText);
			const pages = [];
			if (sitemapRes && sitemapRes.ok) {
				const xml = await sitemapRes.text();
				for (const m of xml.matchAll(/<loc>\s*(https:\/\/cogrev\.qiaomu\.ai\/ep\/(\d{3})-[^<]+?\.html)\s*<\/loc>/gi)) {
					pages.push({ url: m[1], num: Number(m[2]), file: m[1].slice(m[1].lastIndexOf('/') + 1) });
				}
			}
			const payload = { at: Date.now(), data, pages };
			await fs.writeFile(cogrevCacheFile(), JSON.stringify(payload)).catch(() => {});
			cogrevCache.data = payload;
			cogrevCache.at = payload.at;
			return payload;
		} catch (error) {
			try {
				const saved = JSON.parse(await fs.readFile(cogrevCacheFile(), 'utf8'));
				if (saved && saved.data) {
					cogrevCache.data = saved;
					cogrevCache.at = saved.at || 0;
					return saved;
				}
			} catch {}
			throw error;
		} finally {
			cogrevCache.inflight = null;
		}
	})();
	cogrevCache.inflight = task;
	return task;
}

function cogrevNorm(s) {
	return String(s).toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * 上游站点还没收录某一期的某个章节。
 *
 * 认知革命站点先发布新单集元数据（标题、音频、简介），中文精读要等 AI
 * 改写完成后才出现在仓库里，英文文稿要等转录完成后才出现在单集页上。
 * 这不是插件或网络的错误，用独立的 code 告诉客户端，便于自动落到可读章节。
 */
function cogrevNotPublished(resource, num) {
	const labels = { zh: 'Chinese deep read', transcript: 'English transcript' };
	return Object.assign(
		new Error(`cogrev upstream has not published the ${labels[resource] || resource} for episode ${num} yet`),
		{ status: 404, code: 'COGREV_NOT_PUBLISHED', resource, episode: num }
	);
}

/**
 * 给每期对上编号与链接。
 * 先用标题 slug 前缀匹配 sitemap 文件名（拿到确切的期号和站内单集页），
 * 匹配不上的按日期升序位置补号（001 = 最早一期，与 zh/NNN.html 的编号一致）。
 */
function cogrevNumbering(data, pages) {
	const episodes = Array.isArray(data.episodes) ? data.episodes.slice() : [];
	episodes.sort((a, b) => (String(a.date) < String(b.date) ? -1 : String(a.date) > String(b.date) ? 1 : 0));
	const slugIndex = (pages || []).map((p) => ({
		p,
		norm: cogrevNorm(String(p.file || '').replace(/^\d{3}-/, '').replace(/\.html$/, ''))
	}));
	const matched = new Map();
	const usedNums = new Set();
	for (const ep of episodes) {
		const norm = cogrevNorm(ep.title || '').slice(0, 24);
		if (!norm) continue;
		for (const cand of slugIndex) {
			if (!usedNums.has(cand.p.num) && cand.norm.startsWith(norm)) {
				matched.set(ep, cand.p);
				usedNums.add(cand.p.num);
				break;
			}
		}
	}
	const taken = new Set(usedNums);
	const issues = episodes.map((ep, index) => {
		const hit = matched.get(ep) || null;
		// sitemap 匹配到的编号是权威值，直接用；
		// 兜底编号才需要避让已占用的号（理论上极少发生）。
		let num;
		if (hit) {
			num = hit.num;
		} else {
			num = index + 1;
			while (taken.has(num) && num < 1000) num += 1;
		}
		taken.add(num);
		return {
			num,
			dir: `ep${num}`,
			date: ep.date || '',
			en: ep.title || '',
			duration: Number.isFinite(ep.duration) ? ep.duration : null,
			audio: /^https:\/\//i.test(String(ep.audio || '')) ? ep.audio : null,
			link: hit ? hit.url : (/^https:\/\//i.test(String(ep.link || '')) ? ep.link : null),
			official: /^https:\/\//i.test(String(ep.link || '')) ? ep.link : null,
			description: String(ep.description || ''),
			logicalPath: `${COGREV_MAG_KEY}/ep${num}`,
			path: `${COGREV_MAG_KEY}/ep${num}`
		};
	});
	issues.sort((a, b) => (a.num < b.num ? 1 : a.num > b.num ? -1 : 0));
	return issues;
}

async function cogrevMagazine() {
	const mag = MAGAZINES.find((m) => m.key === COGREV_MAG_KEY);
	const { data, pages } = await loadCogrevData();
	const issues = cogrevNumbering(data, pages);
	return {
		...mag,
		issues,
		latest: issues[0] ?? null,
		error: null,
		repo: { owner: COGREV_REPO.owner, repo: COGREV_REPO.repo, branch: COGREV_REPO.branch },
		site: COGREV_SITE
	};
}

function parseCogrevNum(issuePath) {
	const m = /^ep(\d{1,4})$/.exec(String(issuePath || '').split('/')[1] || '');
	return m ? Number(m[1]) : null;
}

async function cogrevIssueMeta(issuePath) {
	const num = parseCogrevNum(issuePath);
	if (!num) throw Object.assign(new Error('invalid cogrev episode path'), { status: 400 });
	const mag = MAGAZINES.find((m) => m.key === COGREV_MAG_KEY);
	const { data, pages } = await loadCogrevData();
	const issue = cogrevNumbering(data, pages).find((i) => i.num === num);
	if (!issue) throw Object.assign(new Error('episode not found'), { status: 404 });
	return {
		path: issuePath,
		dir: issue.dir,
		date: issue.date,
		title: `No.${num} · ${issue.date}`,
		magazine: mag.title,
		cogrev: true,
		zhContent: true,
		num,
		en: issue.en,
		audio: issue.audio,
		duration: issue.duration,
		official: issue.link || issue.official || null,
		officialBrief: issue.description,
		repo: { owner: COGREV_REPO.owner, repo: COGREV_REPO.repo, branch: COGREV_REPO.branch },
		chapters: [
			{ index: 0, title: '中文精读', href: `zh/${num}.html`, kind: 'article' },
			{ index: 1, title: '英文文稿', href: `tr/${num}`, kind: 'article' },
			{ index: 2, title: '官方简介（英文）', href: `desc/${num}`, kind: 'section' }
		]
	};
}

/** 拉取某一期的中文精读 HTML 片段（内存 + 磁盘双层缓存）。 */
async function loadCogrevChapter(num) {
	const hit = cogrevChapterCache.get(num);
	if (hit) {
		const ttl = hit.pending ? COGREV_PENDING_TTL_MS : COGREV_CH_TTL_MS;
		if (Date.now() - hit.at < ttl) {
			if (hit.pending) throw cogrevNotPublished('zh', num);
			return hit.html;
		}
	}
	const target = path.join(cacheDir, `cogrev-zh-${num}.html`);
	try {
		const stat = await fs.stat(target);
		if (stat.isFile() && stat.size > 0) {
			const html = await fs.readFile(target, 'utf8');
			cogrevChapterCache.set(num, { at: Date.now(), html });
			return html;
		}
	} catch {}
	const padded = String(num).padStart(3, '0');
	// 精读片段是十几 KB 的 HTML，走 api.github.com 比常被重置的 raw 稳。
	const apiUrl = `https://api.github.com/repos/${COGREV_REPO.owner}/${COGREV_REPO.repo}/contents/${COGREV_REPO.dataPath}/zh/${padded}.html?ref=${COGREV_REPO.branch}`;
	const res = await fetch(apiUrl, {
		headers: { accept: 'application/vnd.github.raw', 'user-agent': 'dsh-journal-reader-plugin' },
		signal: AbortSignal.timeout(25000)
	}).catch(() => null);
	const finalRes = res && res.ok
		? res
		: await rawGithubFetch(`https://raw.githubusercontent.com/${COGREV_REPO.owner}/${COGREV_REPO.repo}/${COGREV_REPO.branch}/${COGREV_REPO.dataPath}/zh/${padded}.html`, {
			headers: { 'user-agent': 'dsh-journal-reader-plugin' }
		});
	if (finalRes.status === 404) {
		cogrevChapterCache.set(num, { at: Date.now(), pending: true });
		throw cogrevNotPublished('zh', num);
	}
	if (!finalRes.ok) throw Object.assign(new Error(`cogrev chapter download failed: HTTP ${finalRes.status}`), { status: 502 });
	const html = await finalRes.text();
	if (!html.trim()) {
		cogrevChapterCache.set(num, { at: Date.now(), pending: true });
		throw cogrevNotPublished('zh', num);
	}
	await fs.writeFile(target, html).catch(() => {});
	cogrevChapterCache.set(num, { at: Date.now(), html });
	return html;
}

/** episodes.json 的英文官方简介转成段落 HTML（先转义再包 p，杜绝注入）。 */
function cogrevDescHtml(description) {
	return String(description || '')
		.split(/\n{2,}/)
		.map((para) => para.replace(/\s*\n\s*/g, ' ').trim())
		.filter(Boolean)
		.map((para) => `<p>${para.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</p>`)
		.join('\n');
}

/**
 * 从 cogrev 站点单集页提取英文文稿，转成段落 HTML。
 *
 * 单集页把文稿放在 <div class="transcript-text">…</div> 里，纯文本、
 * 按空行分段（没有 p/br 标签）。这里逐层计数 div 找到配对的关闭标签，
 * 解码实体后整体重新转义再包 <p>，保证进阅读器的只有干净段落。
 * 原始页面缓存到磁盘，解析逻辑改进后无需重新下载。
 */
async function cogrevTranscriptHtml(num, pageUrl) {
	const cacheKey = `tr${num}`;
	const hit = cogrevChapterCache.get(cacheKey);
	if (hit) {
		const ttl = hit.pending ? COGREV_PENDING_TTL_MS : COGREV_CH_TTL_MS;
		if (Date.now() - hit.at < ttl) {
			if (hit.pending) throw cogrevNotPublished('transcript', num);
			return hit.html;
		}
	}
	const target = path.join(cacheDir, `cogrev-tr-${num}.html`);
	const openTag = '<div class="transcript-text"';
	let page = null;
	try {
		const stat = await fs.stat(target);
		if (stat.isFile() && stat.size > 0) {
			const saved = await fs.readFile(target, 'utf8');
			// 旧版本会把「页面能打开、但还没有文稿」的壳页也写进缓存，导致
			// 上游后来补了文稿仍然一直报错。不含文稿容器的缓存一律重新获取。
			if (saved.includes(openTag)) page = saved;
		}
	} catch {}
	let fetchedRaw = null;
	const markPending = () => { cogrevChapterCache.set(cacheKey, { at: Date.now(), pending: true }); };
	if (!page) {
		if (!pageUrl || !/^https:\/\/cogrev\.qiaomu\.ai\/ep\//i.test(pageUrl)) {
			throw Object.assign(new Error('this episode has no cogrev page link for the transcript'), { status: 404 });
		}
		const res = await fetch(pageUrl, {
			headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) dsh-journal-reader-plugin' },
			signal: AbortSignal.timeout(30000)
		});
		if (res.status === 404) { markPending(); throw cogrevNotPublished('transcript', num); }
		if (!res.ok) throw Object.assign(new Error(`cogrev episode page HTTP ${res.status}`), { status: 502 });
		page = await res.text();
		fetchedRaw = page;
	}
	const start = page.indexOf(openTag);
	if (start < 0) {
		// 新单集在文稿生成前只有「节目简介」一个 tab。确认是上游还没发布，
		// 而不是页面结构变了：还留着 tr tab 却找不到容器才按解析失败处理。
		if (!/data-tab="tr"|id="panel-tr"|data-panel="tr"/.test(page)) {
			markPending();
			throw cogrevNotPublished('transcript', num);
		}
		throw Object.assign(new Error('transcript container not found on the episode page'), { status: 502 });
	}
	// 开标签可能带 lang 等属性，先跳到它的「>」再数 div 层级。
	const openEnd = page.indexOf('>', start);
	if (openEnd < 0) throw Object.assign(new Error('transcript container not closed'), { status: 502 });
	// 开标签本身已占一层：从 1 开始数，遇到配对的 </div> 回到 0 即结束。
	// （从 0 开始会多吞两个闭合标签和下一个 tab 的开头，最后一段末尾露出
	//  `</div></div><div class="tab-panel" …>` 这串源码。）
	let depth = 1;
	let end = -1;
	const tagRe = /<\/?div\b[^>]*>/g;
	tagRe.lastIndex = openEnd + 1;
	for (const m of page.matchAll(tagRe)) {
		if (m[0].startsWith('</')) depth -= 1;
		else depth += 1;
		if (depth === 0) { end = m.index; break; }
	}
	if (end < 0) throw Object.assign(new Error('transcript container not closed'), { status: 502 });
	const inner = page.slice(openEnd + 1, end);
	const paras = inner
		.split(/\n\s*\n+/)
		.map((para) => decodeEntities(para.replace(/\s*\n\s*/g, ' ').trim()))
		.filter((para) => para.length > 1)
		.map((para) => `<p>${para.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</p>`);
	if (!paras.length) { markPending(); throw cogrevNotPublished('transcript', num); }
	// 只有确实解析出文稿才落盘：不把尚未生成完成的壳页固化成永久缓存。
	if (fetchedRaw !== null) await fs.writeFile(target, fetchedRaw).catch(() => {});
	const html = [
		'<p><em>文稿来源：Megaphone 音频 + 豆包语音识别，机器转写可能有识别错误；对照中文由 AI 翻译。</em></p>',
		...paras
	].join('\n');
	cogrevChapterCache.set(cacheKey, { at: Date.now(), html });
	return html;
}

const AUDIO_URL_RE = /^https:\/\/[^\s]+\/[^\s]*\.(mp3|m4a|aac|ogg|opus|wav)(\?[^\s]*)?$/i;

/** 同源代理播客单集的 mp3：转发 Range，浏览器拖进度条才能秒拖。 */
async function handleAudio(ctx, url, req, res) {
	const num = Number(url.searchParams.get('ep'));
	if (!Number.isInteger(num) || num <= 0) return fail(res, 'invalid episode number', 400);
	try {
		const { data, pages } = await loadCogrevData();
		const issue = cogrevNumbering(data, pages).find((i) => i.num === num);
		if (!issue || !issue.audio || !AUDIO_URL_RE.test(issue.audio)) {
			return fail(res, 'this episode has no audio url', 404);
		}
		const headers = { 'user-agent': 'dsh-journal-reader-plugin' };
		if (req.headers.range) headers.range = req.headers.range;
		const upstream = await fetch(issue.audio, { headers, redirect: 'follow' });
		if (upstream.status !== 200 && upstream.status !== 206) {
			return fail(res, `audio upstream HTTP ${upstream.status}`, 502);
		}
		res.statusCode = upstream.status;
		for (const name of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
			const value = upstream.headers.get(name);
			if (value) res.setHeader(name, value);
		}
		if (!upstream.headers.get('content-type')) res.setHeader('content-type', 'audio/mpeg');
		res.setHeader('cache-control', 'private, max-age=86400');
		if (upstream.body) Readable.fromWeb(upstream.body).pipe(res);
		else res.end();
	} catch (error) {
		if (!res.headersSent) fail(res, error.message || error, 502);
		else if (!res.writableEnded) res.end();
	}
}

/** 从持久化的 tree 缓存里取某个源的刊物列表（网络失败时的兜底）。 */
function magazinesFromCachedTree(source) {
	const entry = (readState().trees || {})[source.id];
	if (!entry || !entry.data) return [];
	try { return issuesFromTree(entry.data, source); } catch { return []; }
}

/**
 * cogrev 的磁盘缓存兜底（同步读，不需要网络）。
 * 网络失败时至少让「认知革命·播客精读」这一本继续出现在期刊架上。
 */
function cogrevMagazineFromDisk() {
	try {
		const raw = fsSync.readFileSync(cogrevCacheFile(), 'utf8');
		const saved = JSON.parse(raw);
		if (!saved || !saved.data) return null;
		const mag = MAGAZINES.find((m) => m.key === COGREV_MAG_KEY);
		if (!mag) return null;
		const issues = cogrevNumbering(saved.data, saved.pages || []);
		return {
			...mag,
			issues,
			latest: issues[0] ?? null,
			repo: { owner: COGREV_REPO.owner, repo: COGREV_REPO.repo, branch: COGREV_REPO.branch },
			site: COGREV_SITE
		};
	} catch {
		return null;
	}
}

/** 给「取不到数据」的刊物生成一句可读的说明（界面上显示在刊物行下方）。 */
function staleNote(reason) {
	const message = String((reason && reason.message) || reason || '');
	if (/rate limit/i.test(message)) {
		return 'GitHub 接口限流，稍后点「刷新」重试（登录 GitHub CLI 可把额度提到 5000 次/小时）';
	}
	if (/HTTP 40[13]|HTTP 5\d\d/.test(message)) return `暂时取不到数据：${message.slice(0, 60)}`;
	return `暂时取不到数据：${message.slice(0, 60) || '网络问题'}`;
}

async function handleIssues(ctx, url, res) {
	const force = url.searchParams.get('refresh') === '1';
	if (force) {
		parsedCache.clear();
		cogrevCache.at = 0;
	}
	try {
		// 每个源一次请求；某个源挂了不影响其它源。
		// 失败的源仍然要出现在列表里（带错误说明），否则刊物会「凭空消失」，
		// 用户只看到少了几本却不知道为什么。
		const settled = await Promise.allSettled([
			...SOURCES.map(async (source) => issuesFromTree(await fetchIssueTree(undefined, source), source)),
			cogrevMagazine()
		]);
		const magazines = [];
		let failed = 0;
		settled.forEach((result, index) => {
			if (result.status === 'fulfilled') {
				// 每个源返回的是「刊物数组」；播客源返回的是单个刊物对象。
				magazines.push(...(Array.isArray(result.value) ? result.value : [result.value]));
				return;
			}
			failed += 1;
			// 播客源（cogrev）没有 GitHub tree，改用它自己的磁盘缓存兜底。
			if (index === SOURCES.length) {
				const cached = cogrevMagazineFromDisk();
				if (cached) {
					magazines.push({ ...cached, error: staleNote(result.reason) });
				} else {
					const mag = MAGAZINES.find((m) => m.key === COGREV_MAG_KEY);
					if (mag) {
						magazines.push({
							...mag,
							issues: [],
							latest: null,
							repo: { owner: COGREV_REPO.owner, repo: COGREV_REPO.repo, branch: COGREV_REPO.branch },
							error: staleNote(result.reason)
						});
					}
				}
				return;
			}
			// 拿缓存的 tree 兜底；有缓存就显示旧数据并标注「可能不是最新」。
			const source = index < SOURCES.length ? SOURCES[index] : null;
			const fallback = source ? magazinesFromCachedTree(source) : [];
			if (fallback.length) {
				magazines.push(...fallback.map((mag) => ({ ...mag, error: mag.error || staleNote(result.reason) })));
				return;
			}
			// 连缓存都没有：按源补出占位条目，让用户看到「这本没取到」而不是消失。
			const mag = source ? MAGAZINES.find((m) => m.source === source.id) : null;
			if (mag) {
				magazines.push({
					...mag,
					issues: [],
					latest: null,
					repo: { owner: source.owner, repo: source.repo, branch: source.branch },
					error: staleNote(result.reason)
				});
			}
		});
		const llm = ctx.get('llm');
		sendJson(res, 200, {
			magazines: magazines.map(summarizeMagazine),
			explainReady: Boolean(llm && typeof llm.stream === 'function'),
			repoHtml: `https://github.com/${SOURCES[0].owner}/${SOURCES[0].repo}`,
			...(failed ? { partial: failed } : {})
		});
	} catch (error) {
		// Serve the persisted tree when quota/network fails, rather than an error page.
		const saved = readState().trees || {};
		const magazines = SOURCES.flatMap((source) => {
			const entry = saved[source.id];
			if (!entry || !entry.data) return [];
			try { return issuesFromTree(entry.data, source); } catch { return []; }
		});
		// 播客源不在 tree 缓存里，同样用磁盘缓存兜底，别让整本刊物消失。
		try {
			const cogrev = cogrevMagazineFromDisk();
			if (cogrev) magazines.push({ ...cogrev, error: staleNote(error) });
		} catch {}
		if (magazines.length) {
			const llm = ctx.get('llm');
			sendJson(res, 200, {
				magazines: magazines.map(summarizeMagazine),
				explainReady: Boolean(llm && typeof llm.stream === 'function'),
				repoHtml: `https://github.com/${SOURCES[0].owner}/${SOURCES[0].repo}`,
				stale: true
			});
			return;
		}
		fail(res, error.message || error, 502);
	}
}

/**
 * 期刊架只回摘要：刊物信息 + 最新一期 + 期数。
 * 完整期号列表由 /jr/api/issues?mag=<key> 按需拉取——期刊架一次要把
 * 六个源、190 期全部传过来，首屏白屏近 1.5 秒。
 */
function summarizeMagazine(mag) {
	return {
		key: mag.key,
		title: mag.title,
		zh: mag.zh,
		cadence: mag.cadence,
		color: mag.color,
		repo: mag.repo,
		count: mag.issues.length,
		latest: mag.latest || null,
		error: mag.error || null
	};
}

/** 某一刊的完整期号列表（展开时才请求）。 */
async function handleMagIssues(ctx, url, res) {
	const key = url.searchParams.get('mag');
	if (key === COGREV_MAG_KEY) {
		try {
			const magazine = await cogrevMagazine();
			sendJson(res, 200, { key, issues: magazine.issues, latest: magazine.latest || null });
		} catch (error) {
			fail(res, error.message || error, 502);
		}
		return;
	}
	const mag = MAGAZINES.find((m) => m.key === key);
	if (!mag) return fail(res, 'unknown magazine', 404);
	const source = sourceById(mag.source);
	try {
		const treeData = await fetchIssueTree(undefined, source);
		const found = issuesFromTree(treeData, source).find((m) => m.key === key);
		if (!found) return fail(res, 'magazine not found in tree', 404);
		sendJson(res, 200, {
			key,
			issues: found.issues,
			latest: found.latest || null
		});
	} catch (error) {
		// 网络不通时退回已缓存的 tree。
		const entry = (readState().trees || {})[source.id];
		if (entry && entry.data) {
			try {
				const found = issuesFromTree(entry.data, source).find((m) => m.key === key);
				if (found) {
					sendJson(res, 200, { key, issues: found.issues, latest: found.latest || null, stale: true });
					return;
				}
			} catch {}
		}
		fail(res, error.message || error, 502);
	}
}

// —— 后台下载任务 ——
//
// 大体积期刊在当前网络下要下十几分钟，不能让「打开这一期」的请求一直挂着
// （浏览器会超时，界面也白屏）。这里把下载放后台跑，客户端轮询进度：
//   POST /jr/api/download?path=…   启动/续传下载，立即返回
//   GET  /jr/api/download?path=…   查询进度
// 下载完成后 ensureParsed 就能命中缓存，正常打开。
const downloadTasks = new Map();

function downloadTaskKey(issuePath) {
	return issuePath;
}

function taskState(task) {
	return {
		state: task.state,
		have: task.have || 0,
		total: task.total || null,
		percent: task.total ? Math.round((task.have / task.total) * 100) : null,
		error: task.error || null,
		resumed: Boolean(task.resumed)
	};
}

async function handleDownload(ctx, url, req, res) {
	if (isCrossSiteRequest(req)) return fail(res, 'cross-site request blocked', 403);
	const issuePath = url.searchParams.get('path');
	if (!issuePath || issuePath.includes('..') || !/^[0-9a-z_]+(?:\/[0-9a-z_.:-]+){1,3}$/i.test(issuePath)) {
		return fail(res, 'invalid issue path', 400);
	}
	const key = downloadTaskKey(issuePath);
	const existing = downloadTasks.get(key);
	// GET 只查询进度，绝不启动/重启下载：客户端会定时轮询，若完成或失败后
	// GET 也新建任务，就会「下完→轮询→再下」死循环并反复重写同一文件。
	if (req.method === 'GET') {
		if (!existing) {
			sendJson(res, 200, { path: issuePath, state: 'idle', have: 0, total: null, percent: null, error: null, resumed: false });
			return;
		}
		sendJson(res, 200, { path: issuePath, ...taskState(existing) });
		return;
	}
	// POST 启动/续传下载。只复用「真的还在跑」的任务：僵尸任务（进程重启后残留、
	// 或下载早已结束）不能挡住重新下载，否则界面会一直停在下载进度条上。
	const alive = existing && existing.state === 'downloading'
		&& existing.startedAt && Date.now() - existing.startedAt < 30 * 60 * 1000;
	if (alive) {
		sendJson(res, 200, { path: issuePath, ...taskState(existing), started: false });
		return;
	}
	const task = { state: 'downloading', have: 0, total: null, error: null, startedAt: Date.now() };
	downloadTasks.set(key, task);
	// 完成/失败的任务不再无限保留；每个键只留最新任务。
	if (downloadTasks.size > 64) {
		for (const [taskKey, old] of downloadTasks) {
			if (downloadTasks.size <= 64) break;
			if (taskKey !== key && old.state !== 'downloading') downloadTasks.delete(taskKey);
		}
	}
	startBackgroundDownload(ctx, issuePath, task);
	sendJson(res, 200, { path: issuePath, ...taskState(task), started: true });
}

/**
 * 后台下载一期（可被自动续传重复调用）。
 * 失败但有进度时保留 .part，下次调用只补缺失的块。
 */
async function startBackgroundDownload(ctx, issuePath, task) {
	const key = downloadTaskKey(issuePath);
	try {
		let resolved = resolveIssuePath(issuePath);
		if (!resolved) throw new Error('unknown magazine path');
		const { source } = resolved;
		if (!issuePathMap.has(resolved.logical)) {
			try {
				const treeData = await fetchIssueTree(undefined, source);
				issuesFromTree(treeData, source);
				resolved = resolveIssuePath(issuePath);
			} catch {}
		}
		// 期号目录名在仓库里五花八门，逐个候选试探（与 loadEpub 同一套逻辑），
		// 否则会用不存在的候选路径去下载。
		let rows = null;
		let usedPath = null;
		for (const candidate of resolved.candidates) {
			try {
				const listing = await cachedListing(candidate, false, undefined, source);
				if (listing && listing.some((row) => row.type === 'file' && /\.epub$/i.test(row.name))) {
					rows = listing;
					usedPath = candidate;
					break;
				}
			} catch {}
		}
		const epubFile = rows && rows.find((row) => row.type === 'file' && /\.epub$/i.test(row.name));
		if (!epubFile) throw new Error('this issue has no epub file');
		const target = path.join(cacheDir, `${cacheFileBase(resolved.logical)}.epub`);
		// 缓存已经就绪（之前读过或上一轮下载完成）：直接标记完成，绝不重复下载整本。
		// 同时认领旧版本命名的缓存，兼容升级前已经缓存好的期号。
		await adoptLegacyCache(target, resolved.logical, usedPath, 'epub').catch(() => {});
		const cachedStat = await fs.stat(target).catch(() => null);
		if (cachedStat && cachedStat.isFile() && cachedStat.size > 0 && await verifyZipFile(target)) {
			task.have = cachedStat.size;
			task.total = cachedStat.size;
			task.state = 'done';
			return;
		}
		const candidates = bigFileCandidates(source, usedPath, epubFile.name);
		await downloadBigFile(candidates, target, (progress) => {
			task.have = progress.have;
			task.total = progress.total;
		});
		task.state = 'done';
		task.have = task.total || task.have;
		parsedCache.delete(issuePath);
	} catch (error) {
		task.state = 'error';
		task.error = String(error.message || error);
		// 部分下载也要保留进度，下次继续。
		const partial = error && error.partial;
		if (partial) {
			task.have = partial.have;
			task.total = partial.total;
			task.state = 'partial';
			// 自动续传：个别分块失败不该要用户重新打开页面才继续。
			// 最多再试 5 轮，每轮只补缺失的块。
			const rounds = Number(task.retryRounds || 0);
			if (rounds < 5) {
				task.retryRounds = rounds + 1;
				task.state = 'downloading';
				setTimeout(() => { downloadTasks.delete(key); startBackgroundDownload(ctx, issuePath, task); }, 1200);
			}
		}
	}
}

async function ensureParsed(issuePath) {
	let entry = parsedCache.get(issuePath);
	if (entry) return entry;
	let resolved = resolveIssuePath(issuePath);
	if (!resolved) throw Object.assign(new Error('unknown magazine path'), { status: 404 });
	const { mag, source, date, candidates } = resolved;

	// 期号目录名在仓库里五花八门（te_ 前缀、多一层年份），猜不靠得住。
	// 期刊架加载时会把真实路径记进 issuePathMap；若直接访问某一期（没先开架），
	// 这里补拉一次 tree 把映射建起来。
	if (!issuePathMap.has(resolved.logical)) {
		try {
			const treeData = await fetchIssueTree(undefined, source);
			issuesFromTree(treeData, source);
			resolved = resolveIssuePath(issuePath);
		} catch {}
	}
	const paths = resolved.candidates;

	// 仓库里的期号目录名可能与逻辑路径不同，逐个候选试探。
	let rows = null;
	let usedPath = null;
	for (const candidate of paths) {
		try {
			const listing = await cachedListing(candidate, false, undefined, source);
			if (listing && listing.some((row) => row.type === 'file' && /\.epub$/i.test(row.name))) {
				rows = listing;
				usedPath = candidate;
				break;
			}
			if (!rows && listing) { rows = listing; usedPath = candidate; }
		} catch {}
	}
	if (!rows) throw Object.assign(new Error('this issue has no epub file'), { status: 404 });
	const epubFile = rows.find((row) => row.type === 'file' && /\.epub$/i.test(row.name));
	if (!epubFile) throw Object.assign(new Error('this issue has no epub file'), { status: 404 });
	const files = {};
	for (const row of rows) {
		if (row.type !== 'file') continue;
		if (/\.epub$/i.test(row.name)) files.epub = row.name;
		if (/\.mobi$/i.test(row.name)) files.mobi = row.name;
		if (/\.pdf$/i.test(row.name)) files.pdf = row.name;
	}
	const buffer = await loadEpub(resolved.logical, usedPath, epubFile.name, source);
	const parsed = parseEpub(buffer);
	const meta = {
		path: issuePath,
		dir: date,
		date,
		title: `${mag.title} ${date}`,
		magazine: mag.title,
		epub: epubFile.name,
		files,
		rawBase: `${usedPath}/`,
		repoPath: usedPath,
		source: source.id,
		// 客户端要用它拼 GitHub / raw 下载链接。
		repo: { owner: source.owner, repo: source.repo, branch: source.branch },
		chapters: parsed.chapters
	};
	entry = { meta, read: parsed.read, readBuffer: parsed.readBuffer };
	// 每条目持有整本 epub 的 Buffer 与解包闭包：限制在最近若干期，避免浏览多期后内存持续上涨。
	if (parsedCache.size >= 6 && !parsedCache.has(issuePath)) parsedCache.delete(parsedCache.keys().next().value);
	parsedCache.set(issuePath, entry);
	return entry;
}

/** Resolve an img src inside a chapter document to its zip-internal entry path. */
function resolveZipPath(chapterHref, src) {
	let dir = chapterHref && chapterHref.includes('/') ? chapterHref.slice(0, chapterHref.lastIndexOf('/') + 1) : '';
	let clean = src.split('#')[0].replace(/^\.?\//, '');
	while (clean.startsWith('../')) {
		clean = clean.slice(3);
		dir = dir.replace(/[^/]+\/$/, '');
	}
	return clean.startsWith('/') ? clean.slice(1) : dir + clean;
}

const ASSET_TYPES = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', svg: 'image/svg+xml', webp: 'image/webp' };

async function handleAsset(ctx, url, res) {
	const issuePath = url.searchParams.get('path');
	const file = url.searchParams.get('file') || '';
	if (!issuePath || issuePath.includes('..') || !/^[0-9a-z_]+(?:\/[0-9a-z_.:-]+){1,3}$/i.test(issuePath)) return fail(res, 'invalid issue path', 400);
	if (!file || file.includes('..')) return fail(res, 'invalid asset path', 400);
	const ext = (file.split('.').pop() || '').toLowerCase();
	const contentType = ASSET_TYPES[ext];
	if (!contentType) return fail(res, 'unsupported asset type', 400);
	try {
		const entry = await ensureParsed(issuePath);
		const buffer = entry.readBuffer(file);
		res.statusCode = 200;
		res.setHeader('content-type', contentType);
		res.setHeader('content-length', String(buffer.length));
		res.setHeader('cache-control', 'private, max-age=86400');
		res.setHeader('x-content-type-options', 'nosniff');
		// SVG 可能内嵌脚本：作为独立文档打开时禁止执行任何脚本/外部资源。
		if (ext === 'svg') res.setHeader('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'");
		res.end(buffer);
	} catch (error) {
		fail(res, error.message || error, error.status || 404);
	}
}

async function handleIssue(ctx, url, res) {
	const issuePath = url.searchParams.get('path');
	if (!issuePath || issuePath.includes('..') || !/^[0-9a-z_]+(?:\/[0-9a-z_.:-]+){1,3}$/i.test(issuePath)) return fail(res, 'invalid issue path', 400);
	if (issuePath.startsWith(`${COGREV_MAG_KEY}/`)) {
		try {
			sendJson(res, 200, await cogrevIssueMeta(issuePath));
		} catch (error) {
			fail(res, error.message || error, error.status || 404);
		}
		return;
	}
	try {
		const entry = await ensureParsed(issuePath);
		sendJson(res, 200, entry.meta);
	} catch (error) {
		fail(res, error.message || error, error.status || 500);
	}
}

async function handleChapter(ctx, url, res) {
	const issuePath = url.searchParams.get('path');
	const rawIndex = url.searchParams.get('index');
	const index = rawIndex === null || rawIndex === '' ? NaN : Number(rawIndex);
	if (!issuePath || !Number.isInteger(index) || index < 0) return fail(res, 'invalid chapter request', 400);
	if (issuePath.startsWith(`${COGREV_MAG_KEY}/`)) {
		try {
			const meta = await cogrevIssueMeta(issuePath);
			const chapter = meta.chapters[index];
			if (!chapter) return fail(res, 'chapter index out of range', 404);
			let html;
			if (chapter.href.startsWith('zh/')) {
				html = sanitizeHtml(await loadCogrevChapter(meta.num), issuePath, chapter.href);
			} else if (chapter.href.startsWith('tr/')) {
				html = await cogrevTranscriptHtml(meta.num, meta.official);
			} else {
				html = cogrevDescHtml(meta.officialBrief);
			}
			sendJson(res, 200, { index, title: chapter.title, html });
		} catch (error) {
			fail(res, error.message || error, error.status || 502, error.code ? { code: error.code, resource: error.resource, episode: error.episode } : undefined);
		}
		return;
	}
	try {
		const entry = await ensureParsed(issuePath);
		const chapter = entry.meta.chapters[index];
		if (!chapter) return fail(res, 'chapter index out of range', 404);
		let html;
		try {
			html = entry.read(chapter.href);
		} catch (error) {
			return fail(res, `cannot read chapter: ${error.message || error}`, 500);
		}
		sendJson(res, 200, { index, title: chapter.title, html: sanitizeHtml(html, issuePath, chapter.href) });
	} catch (error) {
		fail(res, error.message || error, error.status || 500);
	}
}

// —— 大文件并发分块续传下载 ——
//
// 期刊 epub 动辄 20~60MB，问题有两层：
//   1) 到 GitHub raw 的网络在国内常被干扰（ECONNRESET / 403 频控），
//      直连路径（raw / github.com/raw / objects）实测全部被掐。
//   2) 即使通道可用，单连接带宽被限在 50~100 KB/s，28MB 要十分钟。
//
// 解法：
//   通道：api.github.com 的 contents raw 接口优先（解析到亚洲节点，最稳，
//         支持 Range 返回 206），其后是 raw 原站与前缀代理。
//   并发：单连接 ~50KB/s，8 连接并发实测 ~318KB/s（接近本机全网上限），
//         分块并发能把 28MB 从 9 分钟压到 1~2 分钟。
//   续传：已完成的块记在 .part.json 里，下次打开同一期接着下。
const BIG_CHUNK_SIZE = 1024 * 1024;
const BIG_CONCURRENCY = 8;
const BIG_CHUNK_ATTEMPTS = 3;
// 单块超时：慢网络下 1MB 可能要 20~50 秒（实测并发下个别块超过 45 秒被
// 中断），放宽到 90 秒，别让整份下载因为一个慢块失败。
const BIG_CHUNK_TIMEOUT_MS = 90000;

/**
 * 某个仓库文件的可下载候选通道（按可靠度排序）。
 *
 * 只列真正返回二进制的通道：GitHub 的 api.github.com contents 接口在 Range
 * 请求下返回的是 JSON 元数据（几百字节），写进文件就毁了，所以它只能用来
 * 查目录，不能当下载通道。实测：
 *   gh-proxy.com  → 206 + 精确字节数 + ZIP 头 ✓（最稳）
 *   raw 原站      → 206 正确，但国内常被重置（时好时坏）
 *   ghproxy.net   → 502/超时较多
 */
function bigFileCandidates(source, repoPath, fileName) {
	const raw = rawUrl(source, repoPath, fileName);
	// jsDelivr 的 gh CDN 走大厂边缘节点，实测比公共反代快一个数量级，
	// 但它对单文件有 20MB 硬上限（超限直接 403 "File size exceeded..."），
	// 所以带 maxBytes 标记，仅在 total 已知且不超限时启用。
	const jsdelivr = raw.replace(
		/^https:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/([^/]+)\//,
		'https://gcore.jsdelivr.net/gh/$1/$2@$3/'
	);
	return [
		// 实测 gh-proxy.org 明显快于 gh-proxy.com（后者并发常被限到 50~100KB/s/连接）。
		{ url: `https://gh-proxy.org/${raw}`, headers: {} },
		...(jsdelivr !== raw ? [{ url: jsdelivr, headers: {}, maxBytes: 20 * 1000 * 1000 }] : []),
		{ url: `https://gh-proxy.com/${raw}`, headers: {} },
		{ url: raw, headers: {} },
		{ url: `https://ghproxy.net/${raw}`, headers: {} }
	];
}

/**
 * 从一个通道取一段字节；失败抛错以便换通道。
 *
 * 校验返回的是真二进制而不是 JSON：GitHub 的 api.github.com 在 Range 请求下
 * 可能返回几百字节的 JSON 元数据（{"message": ...}），直接写入会把文件毁掉。
 */
async function fetchRangeFrom(candidate, start, end) {
	const res = await fetch(candidate.url, {
		headers: {
			'user-agent': 'dsh-journal-reader-plugin',
			range: `bytes=${start}-${end}`,
			...(candidate.headers || {})
		},
		signal: AbortSignal.timeout(BIG_CHUNK_TIMEOUT_MS)
	});
	if (res.status !== 206 && !res.ok) throw new Error(`HTTP ${res.status}`);
	const buf = Buffer.from(await res.arrayBuffer());
	const expected = end - start + 1;
	// 通道忽略了 Range 回了全量：交给调用方处理。
	if (buf.length === expected) return buf;
	if (buf.length > expected) return buf;
	// 长度不对且不是全量：多半是 JSON 错误信息或网关页。
	const head = buf.slice(0, 16).toString('latin1').trimStart();
	if (head.startsWith('{') || head.startsWith('<')) {
		throw new Error('channel returned metadata instead of file bytes');
	}
	throw new Error(`short chunk ${buf.length}/${expected}`);
}

/** 依次尝试各通道取一段字节。 */
async function fetchRangeWithFallback(candidates, start, end) {
	let lastError = null;
	for (const candidate of candidates) {
		try {
			return await fetchRangeFrom(candidate, start, end);
		} catch (error) {
			lastError = error;
		}
	}
	throw lastError || new Error('all channels failed');
}

/** 探测文件总量（走各通道的 Range content-range）。 */
async function probeTotalSize(candidates) {
	for (const candidate of candidates) {
		try {
			const res = await fetch(candidate.url, {
				headers: {
					'user-agent': 'dsh-journal-reader-plugin',
					range: 'bytes=0-0',
					...(candidate.headers || {})
				},
				signal: AbortSignal.timeout(25000)
			});
			const cr = res.headers.get('content-range');
			let buf = null;
			try { buf = Buffer.from(await res.arrayBuffer()); } catch {}
			// 通道返回 JSON/HTML 错误页时没有可信的 content-range。
			if (buf && buf.length && (buf.slice(0, 1).toString() === '{' || buf.slice(0, 5).toString() === '<html')) continue;
			if (cr) {
				const m = /\/(\d+)\s*$/.exec(cr);
				if (m) return Number(m[1]);
			}
			const len = res.headers.get('content-length');
			if (len && res.status === 200) return Number(len);
		} catch {}
	}
	return null;
}

/**
 * 并发分块下载一个大文件到磁盘，支持断点续传。
 * 同一个 target 的并发调用共享同一次下载（单飞）：后台任务、/issue、/read
 * 可能同时请求同一本 epub，各写各的 .part / .part.json 会互相截断与错位。
 * 返回 { path, resumed }。
 */
const bigFileDownloads = new Map();

function downloadBigFile(candidates, target, onProgress) {
	const key = path.resolve(String(target));
	const existing = bigFileDownloads.get(key);
	if (existing) {
		if (onProgress) existing.listeners.add(onProgress);
		return existing.promise;
	}
	const listeners = new Set();
	if (onProgress) listeners.add(onProgress);
	const entry = { listeners, promise: null };
	entry.promise = runBigDownload(candidates, target, (progress) => {
		for (const listener of Array.from(listeners)) {
			try { listener(progress); } catch {}
		}
	}).finally(() => {
		if (bigFileDownloads.get(key) === entry) bigFileDownloads.delete(key);
	});
	bigFileDownloads.set(key, entry);
	return entry.promise;
}

async function runBigDownload(candidates, target, onProgress) {
	await fs.mkdir(path.dirname(target), { recursive: true });
	const partPath = `${target}.part`;
	const metaPath = `${target}.part.json`;
	const urlKey = candidates.map((c) => c.url).join('|');

	let total = null;
	const doneChunks = new Set();
	try {
		const meta = JSON.parse(await fs.readFile(metaPath, 'utf8'));
		if (meta && meta.urlKey === urlKey) {
			total = Number.isFinite(meta.total) ? meta.total : null;
			for (const c of Array.isArray(meta.chunks) ? meta.chunks : []) doneChunks.add(c);
		}
	} catch {}

	// 自愈：只在「.part 文件根本不存在」时清空记录——那说明 .part 与记录
	// 来自不同来源（换了下载器版本、或被外部清理），继续写只会得到
	// 长度对但内容错的文件。
	//
	// 注意不要用「文件大小 < 已完成块理论字节数」当判据：并发写入时
	// 文件长度可能还没追上最后一次写入（尤其是 truncate 之前残留的长度），
	// 那样会误判为损坏 → 每次下到接近完成就被清零 → 永远循环。
	if (doneChunks.size && total) {
		const stat = await fs.stat(partPath).catch(() => null);
		if (!stat) {
			doneChunks.clear();
			await fs.unlink(metaPath).catch(() => {});
		}
	}

	if (total == null) {
		// 探测/整包下载阶段先跳过有大小限制的 CDN 候选（超限只会 403 浪费时间）。
		const probeCandidates = candidates.filter((c) => !c.maxBytes);
		total = await probeTotalSize(probeCandidates);
		if (total == null) {
			// 拿不到总量就退回一次性下载（小文件可用）。
			for (const candidate of probeCandidates) {
				try {
					const res = await fetch(candidate.url, {
						headers: { 'user-agent': 'dsh-journal-reader-plugin', ...(candidate.headers || {}) },
						signal: AbortSignal.timeout(120000)
					});
					if (!res.ok) continue;
					const buffer = Buffer.from(await res.arrayBuffer());
					await fs.writeFile(target, buffer);
					await fs.unlink(partPath).catch(() => {});
					await fs.unlink(metaPath).catch(() => {});
					return { path: target, resumed: false };
				} catch {}
			}
			throw new Error('cannot determine file size and no channel served the file');
		}
	}

	const chunkCount = Math.ceil(total / BIG_CHUNK_SIZE);
	// 超过 20MB 时剔除 jsDelivr（否则每个分块都要先吃一次 403 再回落）。
	const activeCandidates = candidates.filter((c) => !c.maxBytes || total <= c.maxBytes);
	// 丢弃来自旧文件/旧元数据的非法块号，避免算出负数或越界进度。
	for (const c of Array.from(doneChunks)) {
		if (!Number.isInteger(c) || c < 0 || c >= chunkCount) doneChunks.delete(c);
	}
	// 必须用 'r+' 而不是 'a+'：追加模式下 write 的 position 参数会被忽略，
	// 数据一律堆到文件末尾——并发写的块因此全部错位，文件大小对但内容是乱的。
	let handle = await fs.open(partPath, 'r+').catch(() => null);
	if (!handle) handle = await fs.open(partPath, 'w+').catch(() => null);
	if (!handle) throw new Error('cannot open partial file for writing');
	// 预分配文件长度：在 'r+' 下向超出当前长度的位置写入并不可靠，
	// 先 truncate 到目标长度，定位写就总是落在已分配的空间里。
	await handle.truncate(total).catch(() => {});

	let have = 0;
	try {
		// 进度按「已完成块的字节数」算，而不是逐块累加，也不能用 stat.size：
		// truncate(total) 之后文件大小恒等于 total，未完成任何块时会被当成 100%。
		const bytesOfChunks = (indices) => {
			let sum = 0;
			for (const i of indices) {
				const start = i * BIG_CHUNK_SIZE;
				sum += Math.min(BIG_CHUNK_SIZE, total - start);
			}
			return sum;
		};
		have = bytesOfChunks(doneChunks);
		// 多个 worker 会并发推进度：元数据写入串行化，避免并发 writeFile 互相截断，
		// 并用「执行时的最新集合」而不是调用时的旧快照，防止旧快照覆盖新进度。
		let metaChain = Promise.resolve();
		const saveMeta = () => {
			metaChain = metaChain.then(() => fs.writeFile(metaPath, JSON.stringify({
				urlKey, total, chunks: [...doneChunks], have: bytesOfChunks(doneChunks), at: Date.now()
			})).catch(() => {}));
			return metaChain;
		};

		const pending = [];
		for (let i = 0; i < chunkCount; i++) {
			if (!doneChunks.has(i)) pending.push(i);
		}
		if (!pending.length) {
			await handle.close();
			await fs.rename(partPath, target).catch(async () => {
				await fs.copyFile(partPath, target);
				await fs.unlink(partPath).catch(() => {});
			});
			await fs.unlink(metaPath).catch(() => {});
			return { path: target, resumed: true };
		}

		// 并发下载：块之间互不依赖，固定 worker 数。
		let cursor = 0;
		let canceled = false;
		let fullFile = null;
		const failedChunks = new Map();
		const worker = async () => {
			for (;;) {
				if (canceled) return;
				const index = pending[cursor++];
				if (index === undefined) return;
				const start = index * BIG_CHUNK_SIZE;
				const end = Math.min(start + BIG_CHUNK_SIZE, total) - 1;
				let chunk = null;
				let lastError = null;
				for (let attempt = 1; attempt <= BIG_CHUNK_ATTEMPTS && !chunk; attempt++) {
					if (canceled) return;
					try {
						chunk = await fetchRangeWithFallback(activeCandidates, start, end);
					} catch (error) {
						lastError = error;
						if (attempt < BIG_CHUNK_ATTEMPTS) {
							await new Promise((resolve) => setTimeout(resolve, 700 * attempt));
						}
					}
				}
				if (canceled) return;
				if (!chunk) {
					// 单块失败不拖垮整份下载：记下来，继续下别的块。
					// 收尾时若还有缺口就报错（进度已落盘，下次续传只补这些块）。
					failedChunks.set(index, lastError || new Error('chunk failed'));
					continue;
				}
				const expected = end - start + 1;
				if (chunk.length !== expected) {
					// 通道忽略 Range 回了全量：记下整份内容并通知所有 worker 停手，
					// 等它们都退出后再关闭句柄、写 target —— 不能在 worker 里直接关句柄，
					// 否则其他 worker 还在写会 EBADF，且收尾会误报 download incomplete。
					if (chunk.length === total && index === 0) {
						fullFile = chunk;
						canceled = true;
						return;
					}
					failedChunks.set(index, new Error(`unexpected chunk size ${chunk.length} (want ${expected})`));
					continue;
				}
				await handle.write(chunk, 0, chunk.length, start);
				doneChunks.add(index);
				have = bytesOfChunks(doneChunks);
				await saveMeta();
				onProgress?.({ have, total });
			}
		};

		const workers = [];
		for (let i = 0; i < Math.min(BIG_CONCURRENCY, pending.length); i++) workers.push(worker());
		await Promise.all(workers);

		await handle.close();
		if (fullFile) {
			await fs.writeFile(target, fullFile);
			await fs.unlink(partPath).catch(() => {});
			await fs.unlink(metaPath).catch(() => {});
			return { path: target, resumed: false };
		}
		if (!failedChunks.size && doneChunks.size >= chunkCount) {
			// 完整性校验：epub 是 zip，头部必须是 PK。错位或损坏的缓存在这里被丢弃，
			// 避免下一次读取时抛出难懂的 "zip end-of-central-directory not found"。
			const valid = await verifyZipFile(partPath, total);
			if (!valid) {
				await fs.unlink(partPath).catch(() => {});
				await fs.unlink(metaPath).catch(() => {});
				const error = new Error('downloaded file failed the zip integrity check; it will be downloaded again');
				error.partial = { have: 0, total };
				throw error;
			}
			await fs.rename(partPath, target).catch(async () => {
				await fs.copyFile(partPath, target);
				await fs.unlink(partPath).catch(() => {});
			});
			await fs.unlink(metaPath).catch(() => {});
			return { path: target, resumed: doneChunks.size < chunkCount };
		}
		// 没下完：保留 .part 与进度，下次接着下（只补缺失的块）。
		const missing = failedChunks.size || chunkCount - doneChunks.size;
		const error = new Error(failedChunks.size
			? `${failedChunks.size} 个分块下载失败（${String(failedChunks.values().next().value?.message || 'network error').slice(0, 80)}），下次打开会续传补齐`
			: 'download incomplete');
		error.partial = { have, total, missing };
		throw error;
	} catch (error) {
		await handle.close().catch(() => {});
		throw error;
	}
}

/** 已完成块覆盖的字节总数（用于进度与自愈检查）。 */
function bytesOfChunksTotal(indices, total, chunkSize) {
	let sum = 0;
	for (const i of indices) {
		const start = i * chunkSize;
		sum += Math.min(chunkSize, total - start);
	}
	return sum;
}

/**
 * 校验一个文件是否是结构完整的 zip（epub 即 zip）。
 * 只查两处签名：本地文件头 0x04034b50 与中央目录结束记录 0x06054b50。
 */
async function verifyZipFile(filePath, expectedSize) {
	try {
		const stat = await fs.stat(filePath);
		if (!stat.isFile() || stat.size < 22) return false;
		if (expectedSize && stat.size !== expectedSize) return false;
		const handle = await fs.open(filePath, 'r');
		try {
			const head = Buffer.alloc(4);
			await handle.read(head, 0, 4, 0);
			if (head.readUInt32LE(0) !== 0x04034b50) return false;
			// 从尾部找 EOCD 签名（最多回看 64KB，注释与尾部对齐）。
			const tailSize = Math.min(stat.size, 65536);
			const tail = Buffer.alloc(tailSize);
			await handle.read(tail, 0, tailSize, stat.size - tailSize);
			const eocdSig = 0x06054b50;
			for (let i = tail.length - 22; i >= 0; i--) {
				if (tail.readUInt32LE(i) === eocdSig) return true;
			}
			return false;
		} finally {
			await handle.close();
		}
	} catch {
		return false;
	}
}

/**
 * 缓存文件名（epub/pdf 共用）。
 *
 * 必须统一用「逻辑路径」`<刊物key>/<期号>`：仓库真实路径各源不同
 * （05_wired/2026.12.02 与 06_time/2026-11-09），若下载与读取用不同的键，
 * 就会各写各的文件——后台下载写好了，读取却找不到或读到别的残留。
 */
function cacheFileBase(logicalPath) {
	return String(logicalPath || '').replace(/[^0-9a-z_.-]/gi, '_');
}

/**
 * 旧版本缓存文件名的候选列表。
 *
 * 历史上缓存文件直接用「客户端传入的路径」替换分隔符命名：
 *   01_economist/te_2026.12.12   → 01_economist_te_2026.12.12.epub
 *   TM/2026/2026-12-07           → TM_2026_2026-12-07.epub
 *   02_new_yorker/2026.12.14     → 02_new_yorker_2026.12.14.epub
 * 后来统一成逻辑路径 <magKey>/<YYYY-MM-DD>。不做旧名迁移的话，已缓存过的期号
 * 会因为新路径找不到文件而被当成「没缓存」重新下载。
 */
function legacyCacheNames(logicalPath, repoPath, ext) {
	const names = new Set();
	const logical = String(logicalPath || '');
	const slash = logical.indexOf('/');
	const magKey = slash >= 0 ? logical.slice(0, slash) : logical;
	const date = slash >= 0 ? logical.slice(slash + 1) : '';
	const add = (base) => {
		const clean = String(base || '').replace(/[^0-9a-z_.-]/gi, '_');
		if (clean) names.add(`${clean}.${ext}`);
	};
	if (repoPath) add(repoPath);
	if (magKey && date) {
		add(`${magKey}/${date}`);
		add(`${magKey}/${date.replace(/-/g, '.')}`);
	}
	const rawBase = String(repoPath || '').split('/').filter(Boolean).pop();
	if (rawBase) {
		if (magKey) add(`${magKey}/${rawBase}`);
		add(rawBase);
	}
	names.delete(`${cacheFileBase(logical)}.${ext}`);
	return Array.from(names);
}

/**
 * 发现旧命名的缓存时把它认领为规范名（优先 rename，失败则复制校验后删除旧文件）。
 * 返回是否已有可用缓存。
 */
async function adoptLegacyCache(target, logicalPath, repoPath, ext) {
	for (const name of legacyCacheNames(logicalPath, repoPath, ext)) {
		const legacy = path.join(cacheDir, name);
		try {
			const stat = await fs.stat(legacy);
			if (!stat.isFile() || stat.size === 0) continue;
			if (ext === 'epub' && !(await verifyZipFile(legacy))) continue;
			try {
				await fs.rename(legacy, target);
			} catch {
				await fs.copyFile(legacy, target).catch(() => {});
				const copied = await fs.stat(target).catch(() => null);
				if (!copied || !copied.isFile() || copied.size !== stat.size) {
					await fs.unlink(target).catch(() => {});
					continue;
				}
				await fs.unlink(legacy).catch(() => {});
			}
			return true;
		} catch {}
	}
	return false;
}

async function loadEpub(logicalPath, repoPath, fileName, source) {
	await fs.mkdir(cacheDir, { recursive: true });
	const target = path.join(cacheDir, `${cacheFileBase(logicalPath)}.epub`);
	try {
		const stat = await fs.stat(target);
		// 缓存存在但损坏（历史 bug 或写入中断）：删掉重下，别让读取时抛出
		// 难懂的 zip 错误。
		if (stat.isFile() && stat.size > 0 && await verifyZipFile(target)) return await fs.readFile(target);
		await fs.unlink(target).catch(() => {});
	} catch {}
	// 旧命名缓存：直接认领为规范缓存，不再重新下载整本。
	if (await adoptLegacyCache(target, logicalPath, repoPath, 'epub')) return await fs.readFile(target);
	const candidates = bigFileCandidates(source || SOURCES[0], repoPath, fileName);
	try {
		await downloadBigFile(candidates, target);
	} catch (error) {
		// 分块失败时若已有部分内容，报错里带上进度，用户能知道「下到哪了」。
		if (error.partial) {
			const pct = error.partial.total ? Math.round((error.partial.have / error.partial.total) * 100) : 0;
			throw new Error(`epub download failed (${pct}% 已下载，下次打开会继续): ${error.message || error}`);
		}
		throw error;
	}
	return await fs.readFile(target);
}

/** 确保 PDF 已缓存到磁盘并返回文件路径（不把整本读进内存）。 */
async function ensurePdfFile(logicalPath, repoPath, fileName, source) {
	await fs.mkdir(cacheDir, { recursive: true });
	const target = path.join(cacheDir, `${cacheFileBase(logicalPath)}.pdf`);
	try {
		const stat = await fs.stat(target);
		if (stat.isFile() && stat.size > 0) return target;
	} catch {}
	if (await adoptLegacyCache(target, logicalPath, repoPath, 'pdf')) return target;
	const candidates = bigFileCandidates(source || SOURCES[0], repoPath, fileName);
	try {
		await downloadBigFile(candidates, target);
	} catch (error) {
		if (error.partial) {
			const pct = error.partial.total ? Math.round((error.partial.have / error.partial.total) * 100) : 0;
			throw new Error(`pdf download failed (${pct}% 已下载，下次打开会继续): ${error.message || error}`);
		}
		throw error;
	}
	return target;
}

async function handlePdf(ctx, url, req, res) {
	if (isCrossSiteRequest(req)) return fail(res, 'cross-site request blocked', 403);
	const issuePath = url.searchParams.get('path');
	if (!issuePath || issuePath.includes('..') || !/^[0-9a-z_]+(?:\/[0-9a-z_.:-]+){1,3}$/i.test(issuePath)) return fail(res, 'invalid issue path', 400);
	try {
		const entry = await ensureParsed(issuePath);
		const pdfFile = entry.meta.files.pdf;
		if (!pdfFile) return fail(res, 'this issue has no pdf file', 404);
		const source = sourceById(entry.meta.source);
		const filePath = await ensurePdfFile(entry.meta.path, entry.meta.repoPath, pdfFile, source);
		const stat = await fs.stat(filePath);
		const total = stat.size;
		res.setHeader('content-type', 'application/pdf');
		res.setHeader('accept-ranges', 'bytes');
		res.setHeader('cache-control', 'private, max-age=86400');
		let start = 0;
		let end = total - 1;
		let status = 200;
		const range = req.headers && req.headers.range;
		if (range) {
			const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
			if (!m || (!m[1] && !m[2])) {
				res.statusCode = 416;
				res.setHeader('content-range', `bytes */${total}`);
				res.end();
				return;
			}
			if (!m[1]) {
				// 后缀范围：bytes=-N 表示最后 N 字节。
				const suffix = Number(m[2]);
				if (!Number.isFinite(suffix) || suffix <= 0) {
					res.statusCode = 416;
					res.setHeader('content-range', `bytes */${total}`);
					res.end();
					return;
				}
				start = Math.max(0, total - suffix);
			} else {
				start = Number(m[1]);
				end = m[2] ? Number(m[2]) : total - 1;
			}
			if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start > end || start >= total) {
				res.statusCode = 416;
				res.setHeader('content-range', `bytes */${total}`);
				res.end();
				return;
			}
			end = Math.min(end, total - 1);
			status = 206;
			res.setHeader('content-range', `bytes ${start}-${end}/${total}`);
		}
		res.statusCode = status;
		res.setHeader('content-length', String(end - start + 1));
		if (req.method === 'HEAD' || total === 0) { res.end(); return; }
		const stream = fsSync.createReadStream(filePath, { start, end });
		stream.on('error', () => {
			if (!res.headersSent) fail(res, 'pdf read failed', 500);
			else res.destroy();
		});
		stream.pipe(res);
	} catch (error) {
		if (!res.headersSent) fail(res, error.message || error, error.status || 500);
		else if (!res.writableEnded) res.end();
	}
}

function readBody(req, limit) {
	return new Promise((resolve, reject) => {
		let size = 0;
		const chunks = [];
		req.on('data', (chunk) => {
			size += chunk.length;
			if (size > limit) {
				reject(new Error('payload too large'));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
		req.on('error', reject);
	});
}

async function handleTranslate(ctx, req, res) {
	const llm = ctx.get('llm');
	if (!llm || typeof llm.stream !== 'function') return fail(res, 'LLM service is not available in this profile', 503);
	let body;
	try {
		body = JSON.parse(await readBody(req, 30000));
	} catch {
		return fail(res, 'invalid JSON body', 400);
	}
	const text = typeof body.text === 'string' ? body.text.trim() : '';
	if (!text) return fail(res, 'empty text', 400);
	if (text.length > 8000) return fail(res, 'text too long (max 8000 chars)', 400);
	// engine=google：显式走谷歌翻译（跳过 LLM）；默认先走 LLM，被内容过滤拒时自动落谷歌。
	const engine = body.engine === 'google' ? 'google' : 'llm';
	if (engine === 'google') {
		try {
			const value = await googleTranslate(text);
			res.statusCode = 200;
			res.setHeader('content-type', 'text/plain; charset=utf-8');
			res.setHeader('cache-control', 'no-store');
			res.end(value);
		} catch (error) {
			fail(res, `google translate failed: ${error.message || error}`, 502);
		}
		return;
	}
	if (transCache.has(text)) {
		res.statusCode = 200;
		res.setHeader('content-type', 'text/plain; charset=utf-8');
		res.setHeader('cache-control', 'no-store');
		res.end(transCache.get(text));
		return;
	}
	const model = await resolveModel(ctx, llm);
	if (!model) return fail(res, 'no model configured: set a default model in settings', 503);
	let aborted = false;
	const onAbort = () => { aborted = true; };
	req.on('aborted', onAbort);
	res.on('close', onAbort);
	res.statusCode = 200;
	res.setHeader('content-type', 'text/plain; charset=utf-8');
	res.setHeader('cache-control', 'no-store');
	try {
		const request_ = {
			provider: model.provider,
			model: model.model,
			maxTokens: 4096,
			...(model.reasoningEffort ? { reasoningEffort: model.reasoningEffort } : {}),
			messages: [{
				role: 'user',
				content: [{
					type: 'text',
					text: '你是专业的英文外刊译者。把下面的英文段落翻译成通顺、地道的中文：忠实原意与语气，专有名词保留原文（首次出现可在括号内补中文），习语按中文习惯表达。只输出译文，不要解释，不要复述原文。\n\n段落：\n' + text
				}]
			}]
		};
		// 排队执行，限流时自动退避重试。
		const result = await enqueueLlm(() => streamLlm(
			llm,
			request_,
			(text2) => { if (!aborted) res.write(text2); },
			null,
			(attempt, delay) => { if (!aborted) res.write(`\n[上游中断/限流，${Math.round(delay / 1000)} 秒后自动重试（第 ${attempt} 次）…]\n`); },
			() => aborted
		));
		if (result.aborted) return;
		if (result.error && isContentFilterError(result.error)) {
			// 渠道审查拒译：谷歌翻译没有内容过滤，自动兜底（并写进 LLM 缓存，
			// 下次同段落直接命中，不再走一次注定失败的 LLM 请求）。
			try {
				const value = await googleTranslate(text);
				transCache.set(text, value);
				if (transCache.size > 400) transCache.delete(transCache.keys().next().value);
				if (!aborted) res.write(value);
				return;
			} catch (googleError) {
				if (!aborted) res.write('\n\n' + contentFilterNote('翻译') + `\n（谷歌翻译兜底也失败：${googleError.message || googleError}）`);
				return;
			}
		}
		if (result.error) {
			const note = result.error.message ? `\n\n[翻译失败：${result.error.message}（可再点一次「译」重试）]` : '\n\n[翻译失败]';
			res.write(note);
		} else if (result.text) {
			transCache.set(text, result.text);
			if (transCache.size > 400) transCache.delete(transCache.keys().next().value);
		}
	} catch (error) {
		if (!aborted) {
			res.write(isContentFilterError(error)
				? '\n\n' + contentFilterNote('翻译')
				: `\n\n[翻译失败：${error.message || error}]`);
		}
	} finally {
		req.off('aborted', onAbort);
		res.off('close', onAbort);
		if (!res.writableEnded) res.end();
	}
}

/** Minimal zip reader for epub archives (stored + deflate entries via central directory). */
function parseEpub(buffer) {
	let eocd = -1;
	for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 22 - 65536); i--) {
		if (buffer.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
	}
	if (eocd < 0) throw new Error('invalid epub: zip end-of-central-directory not found');
	const count = buffer.readUInt16LE(eocd + 10);
	let p = buffer.readUInt32LE(eocd + 16);
	const entries = new Map();
	for (let i = 0; i < count; i++) {
		if (p + 46 > buffer.length || buffer.readUInt32LE(p) !== 0x02014b50) break;
		const method = buffer.readUInt16LE(p + 10);
		const compSize = buffer.readUInt32LE(p + 20);
		const nameLen = buffer.readUInt16LE(p + 28);
		const extraLen = buffer.readUInt16LE(p + 30);
		const commentLen = buffer.readUInt16LE(p + 32);
		const localOffset = buffer.readUInt32LE(p + 42);
		const name = buffer.toString('utf8', p + 46, p + 46 + nameLen);
		entries.set(name, { method, compSize, localOffset });
		p += 46 + nameLen + extraLen + commentLen;
	}
	function readBuffer(name) {
		const entry = entries.get(name);
		if (!entry) throw new Error(`missing zip entry: ${name}`);
		const lh = entry.localOffset;
		if (lh + 30 > buffer.length || buffer.readUInt32LE(lh) !== 0x04034b50) throw new Error(`bad local header: ${name}`);
		const nameLen = buffer.readUInt16LE(lh + 26);
		const extraLen = buffer.readUInt16LE(lh + 28);
		const start = lh + 30 + nameLen + extraLen;
		const data = buffer.slice(start, start + entry.compSize);
		if (entry.method === 0) return Buffer.from(data);
		if (entry.method === 8) return zlib.inflateRawSync(data);
		throw new Error(`unsupported zip compression method ${entry.method}`);
	}
	function read(name) {
		return readBuffer(name).toString('utf8');
	}
	function text(name) {
		return read(name);
	}
	const containerXml = text('META-INF/container.xml');
	if (!containerXml) throw new Error('invalid epub: missing META-INF/container.xml');
	const opfMatch = /full-path\s*=\s*"([^"]+)"/i.exec(containerXml);
	if (!opfMatch) throw new Error('invalid epub: no rootfile in container.xml');
	const opfPath = opfMatch[1];
	const opfXml = text(opfPath);
	if (!opfXml) throw new Error(`invalid epub: missing OPF ${opfPath}`);
	const opfDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : '';
	const manifest = new Map();
	for (const item of opfXml.matchAll(/<item\b[^>]*>/gi)) {
		const tag = item[0];
		const id = /\bid\s*=\s*"([^"]+)"/i.exec(tag);
		const href = /\bhref\s*=\s*"([^"]+)"/i.exec(tag);
		if (!id || !href) continue;
		manifest.set(id[1], { href: resolveHref(opfDir, href[1]), tag });
	}
	const spineOrder = [...opfXml.matchAll(/<itemref\b[^>]*\bidref\s*=\s*"([^"]+)"/gi)].map((m) => m[1]);
	let tocByHref = new Map();
	const navItem = [...manifest.values()].find((item) => /properties\s*=\s*"[^"]*\bnav\b/.test(item.tag));
	const ncxId = /<spine\b[^>]*\btoc\s*=\s*"([^"]+)"/i.exec(opfXml)?.[1];
	const ncxHref = ncxId ? manifest.get(ncxId)?.href : undefined;
	if (navItem) {
		const navXml = text(navItem.href);
		if (navXml) tocByHref = parseNavToc(navXml, opfDir);
	} else if (ncxHref) {
		const ncxXml = text(ncxHref);
		if (ncxXml) tocByHref = parseNcxToc(ncxXml, ncxHref.includes('/') ? ncxHref.slice(0, ncxHref.lastIndexOf('/') + 1) : '');
	}
const chapters = [];
const seenHrefs = new Set();
for (const idref of spineOrder) {
	const item = manifest.get(idref);
	if (!item || !/x?html/i.test(item.href.split('.').pop() || '')) continue;
	const bare = item.href.split('#')[0];
	if (seenHrefs.has(bare.toLowerCase())) continue;
	seenHrefs.add(bare.toLowerCase());
	const base = bare.split('/').pop() || bare;
	if (/ad[-_]?page|advertisement/i.test(base)) continue;
	if (/cover/i.test(base)) {
		chapters.push({ index: chapters.length, href: bare, title: '封面 Cover', kind: 'section' });
		continue;
	}
	if (/(^|_)toc\b|book_toc/i.test(base)) {
		chapters.push({ index: chapters.length, href: bare, title: '目录 Contents', kind: 'section' });
		continue;
	}
	let docHtml = '';
	try {
		docHtml = read(bare) || '';
	} catch {
		docHtml = '';
	}
	const textLen = docHtml.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().length;
	let title = tocByHref.get(bare) || tocByHref.get(item.href) || '';
	title = (title || '').trim();
	if (SLUG_TITLE_RE.test(title)) title = '';
	const previous = chapters[chapters.length - 1];
	const sameAsPrevious = Boolean(title && previous && previous.title && previous.title.toLowerCase() === title.toLowerCase());
	// The New Yorker's ncx labels story chapters with the section name; only a tiny
	// back-to-back duplicate is a real divider page. Long texts are real content: never drop them.
	if (sameAsPrevious && textLen < 2000) continue;
	if (sameAsPrevious || !title) {
		// Prefer a more specific title extracted from the document itself.
		let inner = '';
		const heading = /<h([1-3])\b[^>]*>([\s\S]*?)<\/h\1\s*>/i.exec(docHtml);
		if (heading) {
			inner = cleanTitle(heading[2]);
			if (SLUG_TITLE_RE.test(inner)) inner = '';
		}
		if (!inner) {
			// calibre PDF conversions mark the story title as the first bold paragraph
			// after the section-link paragraph (no heading tags at all).
			const paras = [...docHtml.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p\s*>/gi)].slice(0, 6);
			for (const para of paras) {
				const tag = para[1];
				if (/<a\b[^>]*href\s*=\s*"[^"]*(?:magazine|category)\//i.test(tag)) continue;
				if (/<(b|strong)\b[^>]*>/i.test(tag) || /class\s*=\s*"[^"]*\bbold\b[^"]*"/i.test(tag)) {
					const boldEl = /<(?:b|strong|span)\b[^>]*class\s*=\s*"[^"]*\bbold\b[^"]*"[^>]*>([\s\S]*?)<\/(?:b|strong|span)>/i.exec(tag)
						|| /<(?:b|strong)\b[^>]*>([\s\S]*?)<\/(?:b|strong)>/i.exec(tag);
					const raw = boldEl ? boldEl[1] : tag;
					const text = cleanTitle(raw);
					if (text && text.length >= 2 && text.length <= 120 && !/^By\b/i.test(text) && !SLUG_TITLE_RE.test(text)) { inner = text; break; }
				}
			}
		}
		if (!inner) {
			const docTitle = /<title[^>]*>([\s\S]*?)<\/title\s*>/i.exec(docHtml);
			inner = docTitle ? cleanTitle(docTitle[1]) : '';
			if (SLUG_TITLE_RE.test(inner) || /^(untitled|unknown)$/i.test(inner)) inner = '';
		}
		if (inner && inner.toLowerCase() !== title.toLowerCase()) title = inner.slice(0, 100);
	}
	if (!title) {
		const text = cleanTitle(docHtml);
		const stripped = text.replace(/^\S+\.\d{4}\.\d{2}\.\d{2}\s*/, '');
		const head = stripped.slice(0, 600);
		if (/table of contents/i.test(head)) {
			title = '目录 Contents';
		} else {
			let hits = 0;
			for (const label of tocByHref.values()) if (label.length >= 4 && head.includes(label)) hits++;
			if (hits >= 4) title = '目录 Contents';
			else if (/^By\s/.test(stripped) && previous) title = `${previous.title} · Contributors`;
			else title = stripped.slice(0, 60);
		}
	}
	chapters.push({ index: chapters.length, href: bare, title: (title || '').trim(), kind: textLen < 2000 ? 'section' : 'article' });
}
	if (chapters.length === 0) throw new Error('invalid epub: empty spine');
	return {
		chapters,
		read(href) {
			return read(href);
		},
		readBuffer(href) {
			return readBuffer(href);
		}
	};
}

function resolveHref(baseDir, href) {
	const clean = href.replace(/^\.\//, '');
	if (clean.startsWith('/')) return clean.slice(1);
	return baseDir + clean;
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '—', ndash: '–', hellip: '…', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”' };
function decodeEntities(text) {
	return text
		.replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
		.replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
		.replace(/&([a-z]+);/gi, (whole, name) => ENTITIES[name.toLowerCase()] ?? whole);
}

/** Strip real tags, decode entities, then strip tags that were entity-escaped (&lt;em&gt; → em). */
function cleanTitle(text) {
	return decodeEntities(String(text).replace(/<[^>]+>/g, ''))
		.replace(/<[^>]+>/g, '')
		.replace(/\s+/g, ' ')
		.trim();
}

function parseNavToc(navXml, baseDir) {
	const map = new Map();
	for (const anchor of navXml.matchAll(/<a\b[^>]*\bhref\s*=\s*"([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)) {
		const label = cleanTitle(anchor[2]);
		const bare = resolveHref(baseDir, anchor[1].split('#')[0]);
		if (label && bare && !map.has(bare)) map.set(bare, label);
	}
	return map;
}

function parseNcxToc(ncxXml, baseDir) {
	const map = new Map();
	for (const point of ncxXml.matchAll(/<navPoint\b[^>]*>([\s\S]*?)<\/navPoint>/gi)) {
		const label = /<text[^>]*>([\s\S]*?)<\/text>/i.exec(point[1])?.[1];
		const src = /<content\b[^>]*\bsrc\s*=\s*"([^"]+)"/i.exec(point[1])?.[1];
		if (label && src) {
			const decoded = cleanTitle(label);
			const bare = resolveHref(baseDir, src.split('#')[0]);
			if (decoded && bare && !map.has(bare)) map.set(bare, decoded);
		}
	}
	return map;
}

function sanitizeHtml(html, issuePath, chapterHref) {
	let out = html;
	out = out.replace(/<\?xml[\s\S]*?\?>/gi, '');
	out = out.replace(/<!DOCTYPE[^>]*>/gi, '');
	out = out.replace(/<script[\s\S]*?<\/script\s*>/gi, '');
	out = out.replace(/<style[\s\S]*?<\/style\s*>/gi, '');
	out = out.replace(/<head[\s\S]*?<\/head\s*>/gi, '');
	out = out.replace(/<iframe[\s\S]*?<\/iframe\s*>/gi, '');
	out = out.replace(/<noscript[\s\S]*?<\/noscript\s*>/gi, '');
	// <meta http-equiv="refresh"> 与 <link rel=stylesheet/preload> 会把正文导去外部资源。
	out = out.replace(/<meta\b[^>]*>/gi, '');
	out = out.replace(/<link\b[^>]*>/gi, '');
	out = out.replace(/<(object|embed|base|form|input|button|textarea)\b[\s\S]*?(?:<\/\1\s*>|\/?>)/gi, '');
	// Rewrite epub-internal image references to the same-origin asset proxy route.
	out = out.replace(/<img\b[^>]*>/gi, (tag) => {
		const srcMatch = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
		const src = srcMatch ? (srcMatch[1] ?? srcMatch[2] ?? '') : '';
		if (!src) return '';
		if (/^(data|https?):/i.test(src)) return tag;
		const full = resolveZipPath(chapterHref || '', src);
		const proxy = `/jr/api/asset?path=${encodeURIComponent(issuePath || '')}&file=${encodeURIComponent(full)}`;
		return tag.replace(/\bsrc\s*=\s*(?:"[^"]*"|'[^']*')/i, `src="${proxy}"`);
	});
	out = out.replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '');
	out = out.replace(/\s(?:srcdoc|formaction|action|poster)\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '');
	// 链接属性禁止 javascript:/vbscript:/data: 协议；img 的 data:image 已在上面保留。
	out = out.replace(/\b(href)\s*=\s*(["'])\s*(?:javascript|vbscript|data)\s*:[^"']*\2/gi, '$1="#"');
	out = out.replace(/\b(src)\s*=\s*(["'])\s*(?:javascript|vbscript)\s*:[^"']*\2/gi, '$1="#"');
	// 未加引号的协议属性同样拦截。
	out = out.replace(/\s(href|src)\s*=\s*(?:javascript|vbscript|data)\s*:[^\s>]*/gi, '');
	out = out.replace(/\b(href|src)\s*=\s*(["'])\s*javascript\s*:[^"']*\2/gi, '$1="#"');
	// calibre escapes inline emphasis as entities (&lt;em&gt;…&lt;/em&gt;); restore the
	// whitelisted formatting tags so titles and body text render as emphasis, not literal markup.
	out = out.replace(/&lt;(\/?)(em|i|b|strong|cite|sup|sub)\s*&gt;/gi, '<$1$2>');
	return out;
}

function buildExplainPrompt(mode, text) {
	if (mode === 'word') {
		return [
			'你是英语词典助手兼外刊精读老师。请用中文讲解下面这个出现在英文外刊中的单词，按四段输出：',
			'1. 音标与词性标注下的核心释义（简明列出最常用的 2-3 个义项）；',
			'2. 词根词缀或记忆线索（如适用，没有就略过）；',
			'3. 在外刊语境中它的准确含义与语域（正式/口语）；',
			'4. 一个地道例句并给出中文翻译。',
			'直接输出讲解内容，不要复述指令。',
			'',
			`单词：${text}`
		].join('\n');
	}
	return [
		'你是英语外刊精读老师。请用中文精讲下面这句来自英文外刊的句子，按四段输出：',
		'1. 语法结构拆解：找出主干（主谓宾），逐个说明从句和修饰成分，用「修饰语 → 被修饰对象」的方式讲清楚；',
		'2. 关键词汇：挑 3-6 个值得学的词或短语，给出词性与释义；',
		'3. 地道表达：指出可借鉴的写作表达或固定搭配；',
		'4. 背景知识：补充理解这句话需要的背景（如适用，没有就略过）。',
		'直接输出讲解内容，不要复述指令。',
		'',
		`句子：${text}`
	].join('\n');
}

const modelInfoCache = new Map();

async function resolveModel(ctx, llm) {
	const selection = ctx.get('agentDefaultModel');
	if (selection && typeof selection.currentSelection === 'function') {
		const picked = selection.currentSelection();
		if (picked && picked.provider && picked.model) {
			const effort = await lowestReasoningEffort(llm, picked.provider, picked.model);
			return { provider: picked.provider, model: picked.model, ...(effort ? { reasoningEffort: effort } : {}) };
		}
	}
	const providers = typeof llm.listProviders === 'function' ? llm.listProviders() : [];
	for (const provider of providers) {
		try {
			const models = await llm.listModels(provider);
			const model = Array.isArray(models) ? models.find((m) => m && m.id)?.id ?? (typeof models[0] === 'string' ? models[0] : undefined) : undefined;
			if (model) {
				const effort = await lowestReasoningEffort(llm, provider, model);
				return { provider, model, ...(effort ? { reasoningEffort: effort } : {}) };
			}
		} catch {}
	}
	return null;
}

/** Some thinking-first models reject requests without an explicit effort; pick the lowest advertised one. */
async function lowestReasoningEffort(llm, provider, model) {
	const key = `${provider}/${model}`;
	if (modelInfoCache.has(key)) return modelInfoCache.get(key);
	let effort = null;
	try {
		const info = await llm.resolveModelInfo(provider, model);
		const first = info && info.reasoning && Array.isArray(info.reasoning.efforts) ? info.reasoning.efforts[0] : undefined;
		if (first && typeof first.id === 'string') effort = first.id;
	} catch {}
	modelInfoCache.set(key, effort);
	return effort;
}

async function handleExplain(ctx, url, res, req) {
	const llm = ctx.get('llm');
	if (!llm || typeof llm.stream !== 'function') return fail(res, 'LLM service is not available in this profile', 503);
	const text = (url.searchParams.get('text') || '').trim();
	const mode = url.searchParams.get('mode') === 'word' ? 'word' : 'sentence';
	if (!text) return fail(res, 'empty text', 400);
	if (text.length > MAX_EXPLAIN_CHARS) return fail(res, `selection too long (max ${MAX_EXPLAIN_CHARS} chars)`, 400);
	const model = await resolveModel(ctx, llm);
	if (!model) return fail(res, 'no model configured: set a default model in settings', 503);
	let aborted = false;
	const onAbort = () => { aborted = true; };
	req.on('aborted', onAbort);
	res.on('close', onAbort);
	res.statusCode = 200;
	res.setHeader('content-type', 'text/plain; charset=utf-8');
	res.setHeader('cache-control', 'no-store');
	try {
		const request_ = {
			provider: model.provider,
			model: model.model,
			maxTokens: 2048,
			...(model.reasoningEffort ? { reasoningEffort: model.reasoningEffort } : {}),
			messages: [{ role: 'user', content: [{ type: 'text', text: buildExplainPrompt(mode, text) }] }]
		};
		// 排队执行，限流时自动退避重试。
		const result = await enqueueLlm(() => streamLlm(
			llm,
			request_,
			(text2) => { if (!aborted) res.write(text2); },
			null,
			(attempt, delay) => { if (!aborted) res.write(`\n[限流中，${Math.round(delay / 1000)} 秒后重试（第 ${attempt} 次）…]\n`); },
			() => aborted
		));
		if (result.aborted) return;
		if (result.error) {
			const note = isContentFilterError(result.error)
				? '\n\n' + contentFilterNote('AI 讲解')
				: result.error.message ? `\n\n[AI 讲解失败：${result.error.message}]` : '\n\n[AI 讲解失败]';
			res.write(note);
		}
	} catch (error) {
		if (!aborted) {
			res.write(isContentFilterError(error)
				? '\n\n' + contentFilterNote('AI 讲解')
				: `\n\n[AI 讲解失败：${error.message || error}]`);
		}
	} finally {
		req.off('aborted', onAbort);
		res.off('close', onAbort);
		if (!res.writableEnded) res.end();
	}
}

async function handleAsk(ctx, req, res) {
	const llm = ctx.get('llm');
	if (!llm || typeof llm.stream !== 'function') return fail(res, 'LLM service is not available in this profile', 503);
	let body;
	try {
		body = JSON.parse(await readBody(req, 60000));
	} catch {
		return fail(res, 'invalid JSON body', 400);
	}
	const history = Array.isArray(body.messages) ? body.messages : [];
	if (history.length === 0 || history.length > 24) return fail(res, 'messages must be a non-empty array (max 24)', 400);
	for (const m of history) {
		if (!m || (m.role !== 'user' && m.role !== 'assistant') || typeof m.content !== 'string' || !m.content.trim()) return fail(res, 'each message needs role user/assistant and string content', 400);
	}
	const context = typeof body.context === 'string' ? body.context.slice(0, 8000) : '';
	const model = await resolveModel(ctx, llm);
	if (!model) return fail(res, 'no model configured: set a default model in settings', 503);
	let aborted = false;
	const onAbort = () => { aborted = true; };
	req.on('aborted', onAbort);
	res.on('close', onAbort);
	res.statusCode = 200;
	res.setHeader('content-type', 'application/x-ndjson; charset=utf-8');
	res.setHeader('cache-control', 'no-store');
	// 思考过程与正文分帧下发：thinking 模型在给出正文前会思考十几秒，
	// 把 reasoning-delta 一并转发，客户端就能立刻显示「正在思考」而不是干等。
	const send = (frame) => {
		if (!res.writableEnded) res.write(JSON.stringify(frame) + '\n');
	};
	try {
		const sysText = '你是资深英语外刊精读助教。学生正在阅读英文外刊，请用中文回答他们关于文章的问题：解释词汇、语法、背景，或按要求总结、翻译。回答紧扣给出的文章片段；片段之外的信息请注明是背景知识。'
			+ (context ? '\n\n【当前文章片段】\n' + context : '');
		// Hand-built assistant messages lack the durable replay metadata the LLM adapter
		// requires, so multi-turn history is folded into one user message as a transcript.
		const lines = [];
		for (const m of history.slice(0, -1)) {
			lines.push(m.role === 'user' ? `【学生】${m.content}` : `【助教】${m.content}`);
		}
		const last = history[history.length - 1];
		let prompt = sysText;
		if (lines.length) prompt += '\n\n【之前的对话】\n' + lines.join('\n');
		prompt += '\n\n【学生】' + last.content;
		const request_ = {
			provider: model.provider,
			model: model.model,
			maxTokens: 4096,
			...(model.reasoningEffort ? { reasoningEffort: model.reasoningEffort } : {}),
			messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }]
		};
		// 排队执行，限流时自动退避重试。
		// 重试会从头再来一遍，所以重试提示单独一帧，客户端能把它和正文区分开。
		const result = await enqueueLlm(() => streamLlm(
			llm,
			request_,
			(text2) => { if (!aborted) send({ type: 'text', text: text2 }); },
			(text2) => { if (!aborted) send({ type: 'reasoning', text: text2 }); },
			(attempt, delay) => { if (!aborted) send({ type: 'retry', attempt, delay }); },
			() => aborted
		));
		if (result.aborted) return;
		if (result.error) {
			const note = isContentFilterError(result.error)
				? '\n\n' + contentFilterNote('回答')
				: result.error.message ? `\n\n[回答失败：${result.error.message}]` : '\n\n[回答失败]';
			send({ type: 'text', text: note });
		}
	} catch (error) {
		if (!aborted) {
			send({ type: 'text', text: isContentFilterError(error)
				? '\n\n' + contentFilterNote('回答')
				: `\n\n[回答失败：${error.message || error}]` });
		}
	} finally {
		req.off('aborted', onAbort);
		res.off('close', onAbort);
		if (!res.writableEnded) {
			res.write(JSON.stringify({ type: 'done' }) + '\n');
			res.end();
		}
	}
}

// —— Edge TTS（微软云端神经语音）——
// 一个常驻的 Python 子进程跑 speech.py，逐行收发 JSON 帧。这样每句合成的
// 开销只是一次 stdin 写入，不用反复付 Python 的启动时间。
// 进程不可用时返回 null，客户端会退回浏览器的 Web Speech API。
const speechState = {
	child: null,
	pending: new Map(),
	seq: 0,
	failUntil: 0,       // 启动失败后的冷却截止时间，过期后允许重试
	spawnPromise: null, // 单飞：并发请求共享同一次 spawn
	scriptStamp: 0,     // speech.py 的 mtime，用来发现脚本改动并重启常驻进程
};

function pythonCandidates() {
	const list = [];
	// DSH 自带的运行时（安装目录与用户目录各有一份）。
	const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
	list.push(path.join(home, 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'python.exe'));
	list.push(path.join(MODULE_DIR, 'runtime', 'primary-runtime', 'dependencies', 'python', 'python.exe'));
	// PATH 上的 python。
	list.push('python');
	list.push('python3');
	return list;
}

function resolvePython() {
	for (const candidate of pythonCandidates()) {
		if (!candidate.includes(path.sep)) return candidate;
		try { if (existsSync(candidate)) return candidate; } catch {}
	}
	return null;
}

function speechScriptPath() {
	return path.join(MODULE_DIR, 'speech.py');
}

function emitFrame(frame, child = speechState.child) {
	if (!child || !child.stdin || child.stdin.destroyed) return;
	try {
		child.stdin.write(JSON.stringify(frame) + '\n');
	} catch {}
}

/** 拒绝属于某个子进程的所有挂起请求；绝不触碰其他（新）进程的请求。 */
function rejectPendingFor(child, error) {
	for (const [key, entry] of Array.from(speechState.pending)) {
		if (entry.owner !== child) continue;
		speechState.pending.delete(key);
		try { entry.reject(error); } catch {}
	}
}

function handleSpeechFrame(line, child) {
	let frame;
	try { frame = JSON.parse(line); } catch { return; }
	// speech.py 给每个响应带上请求 id：客户端会并发合成（当前段 + 预取下一段），
	// 没有 id 就无法把响应分发给正确的请求。
	const key = frame.id;
	const entry = key ? speechState.pending.get(key) : null;
	// 已被替换的旧进程残留的帧直接丢弃，不能消费新进程的请求。
	if (!entry || entry.owner !== child) return;
	if (frame.type === 'error') {
		speechState.pending.delete(key);
		entry.reject(new Error(frame.message || 'edge tts error'));
		return;
	}
	if (frame.type === 'voices') {
		speechState.pending.delete(key);
		entry.resolve(frame.voices || []);
		return;
	}
	entry.onFrame?.(frame);
	if (frame.type === 'done') {
		speechState.pending.delete(key);
		entry.resolve?.();
	}
}

async function ensureSpeechProcess(ctx) {
	if (Date.now() < (speechState.failUntil || 0)) return null;
	const script = speechScriptPath();
	let stamp = 0;
	try { stamp = fsSync.statSync(script).mtimeMs; } catch {}
	// 常驻的 Python 进程会把启动时的脚本读进内存：改了 speech.py 之后，
	// 老进程仍在跑旧代码。这里比对 mtime，发现变化就换掉它。
	if (speechState.child && !speechState.child.killed) {
		if (!stamp || !speechState.scriptStamp || stamp === speechState.scriptStamp) return speechState.child;
		const old = speechState.child;
		// 先摘掉登记再 kill：旧进程 exit 回调异步到达时不会误清新进程，
		// 也不会拒绝（已属于旧进程的）请求之外的东西。
		speechState.child = null;
		try { old.kill(); } catch {}
	}
	if (speechState.spawnPromise) return speechState.spawnPromise;
	const python = resolvePython();
	if (!python || !existsSync(script)) { speechState.failUntil = Date.now() + 30000; return null; }
	const { spawn } = await import('node:child_process');
	if (speechState.spawnPromise) return speechState.spawnPromise;
	const spawning = (async () => {
		let child;
		try {
			child = spawn(python, [script], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
		} catch {
			speechState.failUntil = Date.now() + 30000;
			return null;
		}
		speechState.child = child;
		speechState.scriptStamp = stamp;
		// 每个子进程独立缓冲，不能再共用全局 buffer（交错帧会被拼成坏 JSON）。
		let buffer = '';
		child.stdout.setEncoding('utf8');
		child.stdout.on('data', (chunk) => {
			if (speechState.child !== child) return;
			buffer += chunk;
			let index;
			while ((index = buffer.indexOf('\n')) >= 0) {
				const line = buffer.slice(0, index).trim();
				buffer = buffer.slice(index + 1);
				if (line) handleSpeechFrame(line, child);
			}
		});
		child.on('error', () => {
			// 只有当前登记的进程才允许改全局状态；旧进程的迟到事件不影响新进程。
			if (speechState.child === child) {
				speechState.child = null;
				speechState.failUntil = Date.now() + 30000;
			}
			rejectPendingFor(child, new Error('edge tts process error'));
		});
		child.on('exit', () => {
			if (speechState.child === child) speechState.child = null;
			rejectPendingFor(child, new Error('edge tts process exited'));
		});
		// 若 python 能启动但缺少 edge_tts，首个请求会收到 error 帧。
		return child;
	})();
	speechState.spawnPromise = spawning;
	try {
		return await spawning;
	} finally {
		if (speechState.spawnPromise === spawning) speechState.spawnPromise = null;
	}
}

async function requestSpeechFrame(request, onFrame, timeoutMs = 120000) {
	const child = await ensureSpeechProcess();
	if (!child) throw new Error('edge tts unavailable');
	return new Promise((resolve, reject) => {
		// 每个请求一个独立的 id 与键：客户端会并发合成（当前段 + 预取下一段），
		// 固定键会让后一个请求覆盖前一个的 pending，导致音频张冠李戴。
		const id = `r${++speechState.seq}`;
		const key = id;
		const timer = setTimeout(() => {
			speechState.pending.delete(key);
			reject(new Error('edge tts timeout'));
		}, timeoutMs);
		speechState.pending.set(key, {
			owner: child,
			onFrame,
			resolve: (value) => { clearTimeout(timer); speechState.pending.delete(key); resolve(value); },
			reject: (error) => { clearTimeout(timer); speechState.pending.delete(key); reject(error); }
		});
		emitFrame({ ...request, id }, child);
	});
}

async function handleVoices(ctx, res) {
	try {
		const voices = await requestSpeechFrame({ op: 'voices' }, null, 20000);
		sendJson(res, 200, { voices });
	} catch (error) {
		fail(res, error.message || error, 503);
	}
}

// —— 词典查询 ——
// 浏览器直连 api.dictionaryapi.dev 常被代理/防火墙拦下（表现为 Failed to fetch），
// 而 Host 侧走 Node 的网络栈通常没问题。放在服务端更稳，也顺带避开 CORS。
const DICT_API = 'https://api.dictionaryapi.dev/api/v2/entries/en/';
const dictCache = new Map();
const DICT_TTL_MS = 10 * 60 * 1000;

async function handleDict(ctx, url, res) {
	const word = (url.searchParams.get('word') || '').trim();
	if (!word) return fail(res, 'empty word', 400);
	if (!/^[A-Za-z][A-Za-z'’-]{0,40}$/.test(word)) return fail(res, 'invalid word', 400);
	const key = word.toLowerCase();
	const hit = dictCache.get(key);
	if (hit && Date.now() - hit.at < DICT_TTL_MS) {
		sendJson(res, 200, hit.value);
		return;
	}
	try {
		// 这个免费接口偶尔首次响应很慢，超时给足 20 秒。
		const upstream = await fetch(DICT_API + encodeURIComponent(word), {
			headers: {
				accept: 'application/json',
				'user-agent': 'dsh-journal-reader-plugin (+https://github.com/hehonghui/awesome-english-ebooks)'
			},
			signal: AbortSignal.timeout(20000)
		});
		if (upstream.status === 404) {
			sendJson(res, 200, { found: false, entries: [] });
			return;
		}
		if (!upstream.ok) {
			fail(res, `dictionary API HTTP ${upstream.status}`, 502);
			return;
		}
		const entries = await upstream.json();
		const value = { found: Array.isArray(entries) && entries.length > 0, entries: Array.isArray(entries) ? entries : [] };
		dictCache.set(key, { at: Date.now(), value });
		sendJson(res, 200, value);
	} catch (error) {
		fail(res, `dictionary lookup failed: ${error.message || error}`, 502);
	}
}

async function handleSpeech(ctx, req, res) {
	if (isCrossSiteRequest(req)) return fail(res, 'cross-site request blocked', 403);
	let body;
	try {
		body = JSON.parse(await readBody(req, 200000));
	} catch {
		return fail(res, 'invalid JSON body', 400);
	}
	const text = typeof body.text === 'string' ? body.text.trim() : '';
	if (!text) return fail(res, 'empty text', 400);
	if (text.length > 20000) return fail(res, 'text too long (max 20000 chars)', 400);
	// 孤立代理项（半个 emoji）会让 Python 的 UTF-8 编码直接失败。
	// 这里把落单的代理项替换掉，宁可少一个符号，也不要整段合成失败。
	const safeText = text.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, ' ');
	const voice = typeof body.voice === 'string' && /^[A-Za-z0-9-]+$/.test(body.voice) ? body.voice : 'en-US-AvaNeural';
	const rate = Number.isFinite(Number(body.rate)) ? Math.min(2, Math.max(0.5, Number(body.rate))) : 1;
	const volume = Number.isFinite(Number(body.volume)) ? Math.min(1, Math.max(0.1, Number(body.volume))) : 1;

	res.statusCode = 200;
	res.setHeader('content-type', 'application/x-ndjson; charset=utf-8');
	res.setHeader('cache-control', 'no-store');

	// 响应是一串 JSON 行（与 speech.py 的帧协议一致），音频以 base64 承载。
	// 统一成一种帧格式，客户端就不必在二进制里猜哪里是 mp3、哪里是时间戳。
	const send = (frame) => {
		if (!res.writableEnded) res.write(JSON.stringify(frame) + '\n');
	};
	send({ type: 'header', voice, rate });
	try {
		await requestSpeechFrame({ op: 'synthesize', text: safeText, voice, rate, volume }, (frame) => {
			if (frame.type === 'audio') send({ type: 'audio', data: frame.data });
			else if (frame.type === 'boundary') {
				send({
					type: 'boundary',
					offset: frame.offset,
					duration: frame.duration,
					text: frame.text
				});
			}
		});
	} catch (error) {
		send({ type: 'error', message: String(error.message || error) });
	}
	send({ type: 'done' });
	res.end();
}

async function handle(ctx, req, res) {
	const url = new URL(String(req.url), 'http://localhost');
	const route = url.pathname.replace(/^\/jr\/api/, '') || '/';
	try {
		if (route === '/translate') {
			if (req.method !== 'POST') {
				res.statusCode = 405;
				res.setHeader('allow', 'POST');
				res.end();
				return;
			}
			return await handleTranslate(ctx, req, res);
		}
		if (route === '/ask') {
			if (req.method !== 'POST') {
				res.statusCode = 405;
				res.setHeader('allow', 'POST');
				res.end();
				return;
			}
			return await handleAsk(ctx, req, res);
		}
		if (route === '/state') return await handleState(ctx, req, res);
		// /speech 与 /download 是 POST 路由，必须排在下面那个「只允许 GET」的
		// 通用守卫之前，否则 POST 会在到达它们之前就被 405 拦下。
		if (route === '/download') {
			if (req.method !== 'POST' && req.method !== 'GET') {
				res.statusCode = 405;
				res.setHeader('allow', 'GET, POST');
				res.end();
				return;
			}
			return await handleDownload(ctx, url, req, res);
		}
		if (route === '/speech') {
			if (req.method !== 'POST') {
				res.statusCode = 405;
				res.setHeader('allow', 'POST');
				res.end();
				return;
			}
			return await handleSpeech(ctx, req, res);
		}
		if (req.method !== 'GET' && req.method !== 'HEAD') {
			res.statusCode = 405;
			res.setHeader('allow', 'GET');
			res.end();
			return;
		}
		if (route === '/issues') return await handleIssues(ctx, url, res);
		if (route === '/mag-issues') return await handleMagIssues(ctx, url, res);
		if (route === '/issue') return await handleIssue(ctx, url, res);
		if (route === '/chapter') return await handleChapter(ctx, url, res);
		if (route === '/read') return await handleRead(ctx, url, req, res);
		if (route === '/pdf') return await handlePdf(ctx, url, req, res);
		if (route === '/asset') return await handleAsset(ctx, url, res);
		if (route === '/audio') return await handleAudio(ctx, url, req, res);
		if (route === '/explain') return await handleExplain(ctx, url, res, req);
		if (route === '/dict') return await handleDict(ctx, url, res);
		if (route === '/voices') return await handleVoices(ctx, res);
		fail(res, 'not found', 404);
	} catch (error) {
		if (!res.headersSent) fail(res, error.message || error, 500);
		else if (!res.writableEnded) res.end();
	}
}

export const inject = ['webServer'];

// 导出 cogrev 数据管线函数，供本地集成测试使用；Host 只读 apply/inject/Config。
export { loadCogrevData, cogrevNumbering, cogrevMagazine, cogrevIssueMeta, loadCogrevChapter, cogrevTranscriptHtml, cogrevDescHtml, googleTranslate, rawGithubFetch, downloadBigFile, bigFileCandidates, verifyZipFile, adoptLegacyCache, legacyCacheNames };

export function apply(ctx, config) {
	LIBRARY_DIR = config && config.libraryDir && String(config.libraryDir).trim()
		? path.resolve(String(config.libraryDir).trim().replace(/^~/, os.homedir()))
		: path.join(os.homedir(), 'Downloads', 'EnglishJournals');
	ctx.effect(() => ctx.webServer.register({
		kind: 'prefix',
		path: '/jr/api',
		handler: (req, res) => { handle(ctx, req, res); }
	}, 'journal-reader: /jr/api routes'), 'journal-reader: route registration');
}
