// ==UserScript==
// @name         微博批量锁脚本 (设为仅自己可见)
// @namespace    https://github.com/wang93wei/lock-weibo
// @version      0.8.9
// @description  在 weibo.com 登录态下按条件批量将自己的微博设为「仅自己可见」，并可选取消筛选范围内的快转。默认 dry-run 预览，二次确认后执行，可随时停止。
// @author       AlanWang
// @supportURL   https://github.com/wang93wei/lock-weibo/issues
// @match        https://weibo.com/u/*
// @match        https://weibo.com/profile/*
// @run-at       document-idle
// @grant        none
// @license      Apache-2.0
// ==/UserScript==

/* global window, document, fetch, URLSearchParams, AbortController, confirm */

/*
 * Interface contracts (verified first-hand 2026-07-27 / 2026-08-29, see
 * .trellis/tasks/archive/2026-07/07-27-weibo-batch-locker/research/weibo-api-notes.md):
 *
 *   List:  GET /ajax/statuses/mymblog?uid=&page=&feature=0[&since_id=]
 *          -> { ok:1, data:{ list:[{id, mid, visible:{type,list_id}, created_at, text_raw}], total, since_id } }
 *
 *   Lock:  POST /ajax/statuses/modifyVisible
 *          Body (form): ids=<idstr>&visible=1   (visible is a STRING "1")
 *          Headers: x-xsrf-token (from document.cookie XSRF-TOKEN), x-requested-with
 *          -> { ok:>0, statuses:[...] }
 *
 *   Delete: POST /ajax/statuses/destroy   (IRREVERSIBLE — opt-in fallback only)
 *          Body: JSON {"id":"<idstr>"}  ⚠️ JSON ONLY (form-encoded is gateway-400'd)
 *          -> HTTP 200 + positive ok or matching deleted status object
 *          Posts that modifyVisible PERM-rejects (暂不支持变更可见范围) ARE
 *          deletable (verified 2026-08-29, API notes §8).
 *
 *   Cancel quick repost: POST /ajax/statuses/destroy
 *          Body (JSON): { id: <ori_mid> }   (never the displayed original mid)
 *          -> { ok:>0, ... }
 *
 *   Visibility enum (from weibo-pro-next bundle):
 *     0=公开 1=仅自己可见 6=好友圈(list) 9=受限 10=粉丝 3=付费会员
 *     Only "仅自己可见" (1) is used here.
 *
 *   Identity: idstr is canonical for ordinary posts. Quick reposts use ori_mid.
 *      2010-era posts have id ≠ mid (idstr "<10位idstr已脱敏>" vs mid
 *      "<17位mid已脱敏>"); the mutating APIs take the idstr. Modern posts
 *      have id == idstr == mid, so only old-post behavior changes.
 */

(function () {
  "use strict";

  // ===========================================================================
  // Config
  // ===========================================================================
  const CONFIG = {
    CONCURRENCY: 3, // searchProfile page waves + lock worker pool (UI: 1~3)
    SEARCH_PAGES_PER_WINDOW: 30, // searchProfile pages per endtime window
    // Per-endpoint sliding-window buckets (10s window each,互不挤占).
    // mymblog 全量时间线分页是限流重灾区（深历史数百页），用严格桶 + 页间隙；
    // searchProfile 时间索引请求量小，用宽松桶；写操作风控最敏感，固定保守不暴露 UI。
    // 15/10s 仅 Python 参考版实测，Tampermonkey 待登录态验证。RISK 命中后 search/写
    // 暂停 RATE_LIMITED_WAIT_MS；mymblog 页级用 PAGE_RISK_WAITS_MS 渐进退避。
    RATE_WINDOW_MS: 10000,
    RATE_MAX_SEARCH: 15, // searchProfile 宽松桶（面板可调 1..15）
    RATE_MAX_TIMELINE: 8, // mymblog 严格桶（面板可调 1..15）
    RATE_MAX_WRITE: 10, // modifyVisible/destroy 固定桶（不暴露 UI）
    MYMBLOG_MIN_GAP_MS: 900, // mymblog 页间最小间隔（可中断 sleep，Abort 透传）
    MYMBLOG_DEEP_PAGE: 300, // 深页起点：400+ 页不再直冲 414
    MYMBLOG_DEEP_EXTRA_MS: 600, // 深页追加间隔
    RUM_SUPPRESSION_GRACE_MS: 3000, // operation finish -> resume APM payloads
    DEFAULT_DELAY_SEC: 1.5, // legacy: min gap hint (window already enforces pacing)
    RATE_LIMITED_WAIT_MS: 30000, // search/写命中 RISK 后的暂停长度
    PAGE_RISK_WAITS_MS: [30000, 60000, 120000], // mymblog 页级 RISK 渐进退避 + ±20% 抖动
    MAX_RETRY: 3, // retries per weibo on transient errors
    MAX_PAGE_RETRY: 3, // retries on a rate-limited page before giving up
    RETRY_BASE_WAIT_MS: 2000, // exponential backoff base
    MAX_PAGES_FALLBACK: 5000, // safety cap to avoid infinite pagination
    PRIVATE_TYPE: 1, // visible.type value for "仅自己可见"
  };

  const VISIBLE_TEXT = {
    0: "公开",
    1: "仅自己可见",
    6: "好友圈",
    9: "受限",
    10: "粉丝可见",
    3: "付费会员可见",
  };

  // Elastic APM 的 payload filter 只能注册、不能移除，因此每个 agent 只注册一次，
  // 再用共享计数与截止时间控制是否丢弃。该机制仅 best-effort 抑制操作相关 RUM，
  // 不改写 Fetch/XHR，也不参与四个业务接口的限流。
  const rumSuppressionState = {
    activeCount: 0,
    graceUntil: 0,
    registeredAgents: new WeakSet(),
  };
  let rumSuppressionNoticeShown = false;

  /**
   * Temporarily drop Elastic APM RUM payloads. The returned release is
   * synchronous and idempotent, and deliberately independent of AbortSignal.
   */
  function beginRumSuppression() {
    const apm = window.elasticApm;
    const canTrackAgent =
      (typeof apm === "object" && apm !== null) || typeof apm === "function";
    if (!canTrackAgent) return () => {};

    if (!rumSuppressionState.registeredAgents.has(apm)) {
      if (typeof apm.addFilter !== "function") return () => {};
      // Mark before calling: even a throwing agent is attempted at most once.
      // This filter is best-effort; registration failure must stay a no-op.
      rumSuppressionState.registeredAgents.add(apm);
      try {
        apm.addFilter((payload) => {
          if (
            rumSuppressionState.activeCount > 0 ||
            Date.now() < rumSuppressionState.graceUntil
          ) {
            return false;
          }
          return payload;
        });
      } catch (_) {
        return () => {};
      }
    }

    rumSuppressionState.activeCount++;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      rumSuppressionState.activeCount = Math.max(0, rumSuppressionState.activeCount - 1);
      rumSuppressionState.graceUntil = Math.max(
        rumSuppressionState.graceUntil,
        Date.now() + CONFIG.RUM_SUPPRESSION_GRACE_MS
      );
    };
    release.enabled = true;
    return release;
  }

  function logRumSuppressionNotice(onLog, release) {
    if (!release.enabled || rumSuppressionNoticeShown) return;
    rumSuppressionNoticeShown = true;
    onLog("已临时抑制微博 RUM 上报（best-effort），操作完成 3 秒后自动恢复。", "muted");
  }

  // ===========================================================================
  // Utils
  // ===========================================================================

  /** Logged-in user's uid from trusted page config; never inferred from the route. */
  function getLoginUid() {
    const cfg = window.$CONFIG;
    if (!cfg) return null;
    const candidates = [cfg.uid, cfg.user?.idstr, cfg.user?.id];
    for (const candidate of candidates) {
      const uid = exactId(candidate);
      if (uid) return uid;
    }
    return null;
  }

  function getProfileUid() {
    const match = window.location.pathname.match(/^\/(?:u|profile)\/([1-9]\d*)(?:\/|$)/);
    return match ? match[1] : null;
  }

  // URL 仅用于面板提示，预览和写入必须使用登录态 UID。
  function getUid() {
    return getLoginUid() ?? getProfileUid();
  }

  /** SPA route change: pushState / replaceState / popstate. */
  function onSpaNavigate(cb) {
    const fire = () => {
      try {
        cb();
      } catch (e) {
        console.warn("[wbl] spa navigate hook", e);
      }
    };
    const wrap = (type) => {
      const orig = history[type];
      if (typeof orig !== "function") return;
      history[type] = function (...args) {
        const ret = orig.apply(this, args);
        fire();
        return ret;
      };
    };
    wrap("pushState");
    wrap("replaceState");
    window.addEventListener("popstate", fire);
  }

  /** Extract XSRF-TOKEN from document.cookie (verified non-HttpOnly). */
  function getXsrfToken() {
    const m = document.cookie.match(/(?:^|;\s*)XSRF-TOKEN=([^;]+)/);
    if (!m) return "";
    try {
      return decodeURIComponent(m[1]);
    } catch (_) {
      return m[1];
    }
  }

  /** Weibo created_at -> Date. e.g. "Sat Jul 25 11:37:50 +0800 2026". */
  function parseWeiboDate(s) {
    const t = Date.parse(s);
    return Number.isNaN(t) ? null : new Date(t);
  }

  /** YYYY-MM-DD string for a Date (local). */
  function toDayStr(d) {
    if (!d) return "";
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${d.getFullYear()}-${m}-${day}`;
  }

  /**
   * "YYYY-MM-DD" -> Unix seconds (+0800 local timezone, as Weibo's
   * searchProfile expects). `endOfDay=true` returns 23:59:59 of that day so a
   * user's end date includes the whole day; otherwise 00:00:00.
   * Returns null on bad input.
   */
  function dateStrToEpochSec(dateStr, endOfDay) {
    if (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return null;
    const parts = dateStr.split("-").map(Number);
    const d = new Date(parts[0], parts[1] - 1, parts[2], endOfDay ? 23 : 0, endOfDay ? 59 : 0, endOfDay ? 59 : 0);
    return Math.floor(d.getTime() / 1000);
  }

  /** Current time as Unix seconds. */
  function nowEpochSec() {
    return Math.floor(Date.now() / 1000);
  }

  /**
   * Return today's YYYY-MM-DD shifted back by `months` whole months.
   * Subtracts months by hand and CLAMPS the day to the target month's last
   * day, because JS Date.setMonth overflows instead (Mar 31 - 1 month would
   * become Mar 3, not Feb 28 — a real bug that would silently break filtering
   * when "today" lands on the 29th/30th/31st).
   * Examples: Jul 27 - 3 months -> "2026-04-27"; Mar 31 - 1 month -> "2026-02-28".
   */
  function cutoffDayMonthsAgo(months) {
    const now = new Date();
    let y = now.getFullYear();
    let m = now.getMonth() - months; // 0-based; may go negative
    while (m < 0) { m += 12; y -= 1; }
    while (m > 11) { m -= 12; y += 1; }
    const lastDay = new Date(y, m + 1, 0).getDate(); // day 0 of next month = last day of target
    const day = Math.min(now.getDate(), lastDay);
    return toDayStr(new Date(y, m, day));
  }

  /**
   * Compare two mids as numbers (16-digit ids exceed Number.MAX_SAFE_INTEGER,
   * but mids are fixed-width and monotonically increasing, so lexicographic
   * order == numeric order when equal-length; length is the tiebreaker).
   */
  function cmpMid(a, b) {
    a = String(a).replace(/^0+(?=\d)/, "");
    b = String(b).replace(/^0+(?=\d)/, "");
    if (a.length !== b.length) return a.length - b.length;
    return a < b ? -1 : a > b ? 1 : 0;
  }

  // JSON 数字一旦丢失精度就无法还原。旧微博的 mid 也可能与 id 不同。
  function exactId(value) {
    if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
    if (typeof value === "string" && /^[1-9]\d*$/.test(value)) return value;
    return "";
  }

  /**
   * Canonical weibo id (idstr) used for ordinary posts (modifyVisible/destroy),
   * dedup and filters. ⚠️ For 2010-era posts id ≠ mid (verified 2026-08-29:
   * idstr "<10位idstr已脱敏>" vs mid "<17位mid已脱敏>") and the mutating APIs take
   * the idstr. Modern posts have id == idstr == mid, so only old-post behavior
   * changes.
   */
  function statusId(blog) {
    return exactId(blog?.idstr ?? blog?.id ?? blog?.mid);
  }

  /** True if the weibo is already "仅自己可见". Always returns a boolean.
   *  Coerces type so both number 1 and string "1" count (API drift has done both). */
  function isPrivate(blog) {
    return Boolean(blog && blog.visible && Number(blog.visible.type) === CONFIG.PRIVATE_TYPE);
  }

  /**
   * True for「快转」feed entries. mymblog represents a quick repost as the
   * original author's status plus an ori_uid pointing at the logged-in user;
   * it is not an owned status and its menu only offers「取消快转」.
   *
   * Prefer the official menu marker. The ownership-shape fallback covers
   * searchProfile / future list variants that omit mblog_menus_new.
   */
  function isQuickRepost(blog, uid) {
    if (!blog) return false;
    const menus = Array.isArray(blog.mblog_menus_new) ? blog.mblog_menus_new : [];
    if (menus.some((menu) => menu && menu.type === "mblog_menus_cancel_quick_forward")) return true;

    const ownerUid = blog.user && (blog.user.idstr ?? blog.user.id);
    return Boolean(
      uid &&
      blog.ori_uid != null &&
      String(blog.ori_uid) === String(uid) &&
      ownerUid != null &&
      String(ownerUid) !== String(uid) &&
      !blog.retweeted_status
    );
  }

  // 快转的展示微博可能相同，去重时按实际关系区分，缺关系 ID 的跳过项单独计数。
  function previewKey(blog, uid) {
    if (!isQuickRepost(blog, uid)) return statusId(blog);
    const relation = exactId(blog.ori_mid);
    if (relation) return `quick:${relation}`;
    return statusId(blog) ? `missing:${statusId(blog)}` : "";
  }

  /** Normalize one API item into the only action model consumed by UI/execution. */
  function makePreviewItem(blog, uid, cancelQuickReposts) {
    const mid = statusId(blog);
    const quickRepost = isQuickRepost(blog, uid);
    const item = {
      mid,
      actionId: mid,
      action: "lock",
      date: toDayStr(parseWeiboDate(blog.created_at)),
      visible: visibleText(blog),
      isPrivate: isPrivate(blog),
      completed: false,
      skipReason: "",
      text: (blog.text_raw || "").slice(0, 40),
    };

    if (quickRepost) {
      item.actionId = exactId(blog.ori_mid);
      item.isPrivate = false; // visible belongs to the original status, not this repost relation.
      if (!cancelQuickReposts) {
        item.action = "skip";
        item.skipReason = "quickRepostDisabled";
      } else if (item.actionId) {
        item.action = "cancelQuickRepost";
      } else {
        item.action = "skip";
        item.skipReason = "missingOriMid";
      }
    } else if (!mid) {
      item.action = "skip";
      item.skipReason = "invalidId";
    } else if (item.isPrivate) {
      item.action = "skip";
      item.skipReason = "alreadyPrivate";
    }
    return item;
  }

  /** A preview item is an unfinished lock action. */
  function isPreviewLockable(item) {
    return Boolean(item && item.action === "lock" && !item.completed);
  }

  function isPreviewCancelable(item) {
    return Boolean(item && item.action === "cancelQuickRepost" && !item.completed);
  }

  function countLockable(hits) {
    return Array.isArray(hits) ? hits.filter(isPreviewLockable).length : 0;
  }

  function countCancelable(hits) {
    return Array.isArray(hits) ? hits.filter(isPreviewCancelable).length : 0;
  }

  function visibleText(blog) {
    const t = blog && blog.visible && blog.visible.type;
    return VISIBLE_TEXT[t] != null ? VISIBLE_TEXT[t] : `type=${t}`;
  }

  /** Sleep that can be aborted via AbortSignal. */
  function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) {
        reject(new DOMException("Aborted", "AbortError"));
        return;
      }
      function onAbort() {
        clearTimeout(timer);
        reject(new DOMException("Aborted", "AbortError"));
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /**
   * Yield to the browser so it can paint pending DOM changes (log lines,
   * counters). Without this, a tight await-loop keeps deferring repaints and
   * the panel appears frozen even though requests are firing (visible in F12).
   * requestAnimationFrame resolves before the next paint; the outer setTimeout
   * guarantees the macrotask boundary browsers need to actually render.
   */
  function yieldToRender() {
    return new Promise((resolve) => requestAnimationFrame(() => resolve()));
  }

  /** Random delay around `baseSec` (±20%). */
  function randomDelayMs(baseSec) {
    return Math.round(baseSec * (0.8 + Math.random() * 0.4) * 1000);
  }

  /** mymblog 页级 RISK 渐进等待：30s→60s→120s + ±20% 抖动。attempt 从 1 起。 */
  function pageRiskWaitMs(attempt) {
    const waits = CONFIG.PAGE_RISK_WAITS_MS;
    const base = waits[Math.min(Math.max(1, attempt), waits.length) - 1];
    return Math.round(base * (0.8 + Math.random() * 0.4));
  }

  /**
   * Sliding-window rate limiter factory. Each instance throttles ONE bucket
   * (searchProfile / mymblog / modifyVisible+destroy) so that at most `max` requests happen
   * within any trailing `windowMs` window. This mirrors how platforms actually
   * detect abuse (request density over time), which fixed inter-request delays
   * only approximate.
   *
   * Usage: `await searchLimiter.acquire(signal)` (or timeline/write bucket)
   * before every network call.
   * Returns the ms it waited (0 if no wait).
   */
  function createRateLimiter(windowMs, max) {
    const timestamps = []; // ms timestamps of admitted requests, ascending
    let cfgWindow = windowMs;
    let cfgMax = max;
    return {
      async acquire(signal) {
        while (true) {
          if (signal && signal.aborted)
            throw new DOMException("Aborted", "AbortError");
          const now = Date.now();
          // Drop timestamps that fell out of the window.
          while (timestamps.length && now - timestamps[0] >= cfgWindow) {
            timestamps.shift();
          }
          if (timestamps.length < cfgMax) {
            timestamps.push(now);
            return;
          }
          // Window full: wait until the oldest request ages out, then re-check.
          const wait = cfgWindow - (now - timestamps[0]) + 5;
          await sleep(wait, signal);
        }
      },
      /** Reconfigure at runtime (e.g. when the user changes the panel input). */
      setMax(m) {
        cfgMax = Math.max(1, Math.floor(m));
      },
      // Test/inspect helper: how many requests are currently in-window.
      _inWindow() {
        const now = Date.now();
        while (timestamps.length && now - timestamps[0] >= cfgWindow) timestamps.shift();
        return timestamps.length;
      },
    };
  }

  // Per-endpoint buckets: searchProfile 宽松 / mymblog 严格 / 写操作独立，互不挤占。
  // 预览期只有读、执行期只有写，同时打满三桶的场景不存在。
  const searchLimiter = createRateLimiter(CONFIG.RATE_WINDOW_MS, CONFIG.RATE_MAX_SEARCH);
  const timelineLimiter = createRateLimiter(CONFIG.RATE_WINDOW_MS, CONFIG.RATE_MAX_TIMELINE);
  const writeLimiter = createRateLimiter(CONFIG.RATE_WINDOW_MS, CONFIG.RATE_MAX_WRITE);

  // ===========================================================================
  // API layer
  // ===========================================================================

  /**
   * Match weibo-pro-next XHR headers (verified 2026-07-28 on mymblog/searchProfile):
   *   accept, client-version, server-version, traceparent, x-requested-with, x-xsrf-token
   * Browser auto-fills cookie / user-agent / referer / sec-fetch-* / accept-language
   * when fetch() runs same-origin with credentials:"include" — do NOT set those
   * (several are forbidden header names in the Fetch spec).
   *
   * Official axios interceptor (weibo-pro-next bundle) does exactly:
   *   headers["client-version"] = window.$VERSION.CLIENT
   *   headers["server-version"] = window.$VERSION.SERVER
   * Page boots with:
   *   window.$VERSION = { CLIENT: "3.0.0", SERVER: "v2026.07.23.1" }
   * We mirror that; scrape / fallback only if $VERSION is missing (early boot).
   */
  // Fallbacks re-captured 2026-08-29 ($VERSION format drifted: CLIENT is now
  // "vX.Y.NNN" style, e.g. "v1.1.243", no longer plain "3.0.0").
  const CLIENT_VERSION_FALLBACK = "v1.1.243";
  const SERVER_VERSION_FALLBACK = "v2026.08.27.1";
  let cachedClientVersion = null;
  let cachedServerVersion = null;

  /** Read window.$VERSION once; returns { client, server } (may be partial). */
  function readWindowVersion() {
    try {
      const v = window.$VERSION;
      if (!v || typeof v !== "object") return {};
      return {
        client: typeof v.CLIENT === "string" && v.CLIENT ? v.CLIENT : null,
        server: typeof v.SERVER === "string" && v.SERVER ? v.SERVER : null,
      };
    } catch (_) {
      return {};
    }
  }

  function getClientVersion() {
    if (cachedClientVersion) return cachedClientVersion;
    const fromWin = readWindowVersion().client;
    if (fromWin) {
      cachedClientVersion = fromWin;
      return cachedClientVersion;
    }
    // Late fallback: scrape inline boot script `CLIENT: 'x.y.z'`
    try {
      const head = (document.head && document.head.innerHTML) || "";
      const m = head.match(/CLIENT\s*:\s*['"]([\w.-]+)['"]/);
      if (m) {
        cachedClientVersion = m[1];
        return cachedClientVersion;
      }
    } catch (_) {
      /* ignore */
    }
    cachedClientVersion = CLIENT_VERSION_FALLBACK;
    return cachedClientVersion;
  }

  function getServerVersion() {
    if (cachedServerVersion) return cachedServerVersion;
    const fromWin = readWindowVersion().server;
    if (fromWin) {
      cachedServerVersion = fromWin;
      return cachedServerVersion;
    }
    try {
      const head = (document.head && document.head.innerHTML) || "";
      const m =
        head.match(/SERVER\s*:\s*['"](v20\d{2}\.\d{2}\.\d{2}\.\d+)['"]/) ||
        head.match(/\b(v20\d{2}\.\d{2}\.\d{2}\.\d+)\b/);
      if (m) {
        cachedServerVersion = m[1];
        return cachedServerVersion;
      }
    } catch (_) {
      /* ignore */
    }
    cachedServerVersion = SERVER_VERSION_FALLBACK;
    return cachedServerVersion;
  }

  /** W3C traceparent: 00-<32 hex trace id>-<16 hex span id>-00 */
  function makeTraceparent() {
    const hex = (n) => {
      const a = new Uint8Array(n);
      (window.crypto || window.msCrypto).getRandomValues(a);
      return Array.from(a, (b) => b.toString(16).padStart(2, "0")).join("");
    };
    return `00-${hex(16)}-${hex(8)}-00`;
  }

  function apiHeaders(isPost, contentType) {
    const h = {
      accept: "application/json, text/plain, */*",
      "client-version": getClientVersion(),
      "server-version": getServerVersion(),
      traceparent: makeTraceparent(),
      "x-requested-with": "XMLHttpRequest",
      "x-xsrf-token": getXsrfToken(),
    };
    if (isPost) h["content-type"] = contentType || "application/x-www-form-urlencoded";
    return h;
  }

  async function readApiBody(res) {
    const raw = await res.text();
    let data = null;
    if (raw) {
      try {
        data = JSON.parse(raw);
      } catch (_) {
        // Keep raw text so non-JSON gateway responses remain diagnosable.
      }
    }
    return {
      raw,
      data,
      message: String((data && (data.message || data.msg || data.error)) || raw || "").trim(),
    };
  }

  function hasPositiveOk(data) {
    const ok = data?.ok;
    if (typeof ok !== "number" && typeof ok !== "string") return false;
    const value = Number(ok);
    return Number.isFinite(value) && value > 0;
  }

  /** Classify mutation failures so only network/5xx and RISK are retried. */
  function mutationError(name, res, body, opts) {
    const msg = body.message;
    const ok = body.data && body.data.ok;
    let code = "BUSINESS";
    if (res.status === 401 || res.status === 403 || ok === -100 || /login|登录/i.test(msg)) code = "AUTH";
    else if (res.status === 414 || res.status === 429 || /频次|频繁|过快|limit|too many/i.test(msg)) code = "RISK";
    else if (res.status >= 500) code = "TRANSIENT";
    else if (opts?.detectNotOwn && /not your own weibo/i.test(msg)) code = "NOT_OWN";
    // PERM 可触发不可逆删除，只接受已核实的可见范围拒绝响应。
    else if (
      name === "modifyVisible" && res.status === 400 && ok === 0 &&
      typeof body.data.message === "string" && /^此条微博暂不支持变更可见范围。?$/.test(body.data.message.trim())
    ) code = "PERM";

    const statusPart = res.ok ? `ok=${ok ?? "?"}` : `HTTP ${res.status}`;
    const e = new Error(`${name} ${statusPart}${msg ? `: ${msg}` : ""}`);
    e.code = code;
    return e;
  }

  /** Fetch one page of the user's own weibo timeline. Returns data.data. */
  async function fetchBlogPage({ uid, page, sinceId }, signal) {
    await timelineLimiter.acquire(signal); // mymblog 严格桶
    // 页间最小间隔 + 深页加压（可中断，Abort 透传），避免 400+ 页直冲 414。
    let gap = CONFIG.MYMBLOG_MIN_GAP_MS;
    if (page >= CONFIG.MYMBLOG_DEEP_PAGE) gap += CONFIG.MYMBLOG_DEEP_EXTRA_MS;
    if (gap > 0) await sleep(gap, signal);
    const params = new URLSearchParams({ uid, page: String(page), feature: "0" });
    if (sinceId) params.set("since_id", String(sinceId));
    const url = `https://weibo.com/ajax/statuses/mymblog?${params.toString()}`;
    const res = await fetch(url, {
      headers: apiHeaders(false),
      credentials: "include",
      signal,
    });
    // 403 => auth; 414/429 => weibo rate-limiting gateway (often with "频次过快")
    if (res.status === 403) {
      const e = new Error("Cookie 已过期或未登录 (HTTP 403)");
      e.code = "AUTH";
      throw e;
    }
    if (res.status === 414 || res.status === 429) {
      const e = new Error(`访问频次过快，被微博限流 (HTTP ${res.status})`);
      e.code = "RISK";
      throw e;
    }
    if (!res.ok) throw new Error(`mymblog HTTP ${res.status}`);
    const data = await res.json();
    if (data.ok !== 1) {
      const msg = data.msg || "";
      const e = new Error(`mymblog ok=${data.ok} ${msg}`.trim());
      // weibo sometimes returns ok:0 with a "频次/频繁/limit" message instead of an HTTP code
      if (/频次|频繁|过快|limit|too many/i.test(msg)) e.code = "RISK";
      else if (data.ok === 0 && /login|登录/i.test(msg)) e.code = "AUTH";
      else e.code = "API";
      throw e;
    }
    if (!data.data || !Array.isArray(data.data.list)) {
      throw new Error("mymblog 响应结构异常");
    }
    return data.data;
  }

  // 等待限流期间也可能切换账号。每次写入前按登录态核对预览所属账号。
  function checkWriteTarget(uid, id, waitSignal) {
    if (waitSignal.aborted) throw new DOMException("Aborted", "AbortError");
    if (!uid || getLoginUid() !== uid) {
      const err = new Error("登录账号已变化或无法确认，请重新预览。");
      err.code = "AUTH";
      throw err;
    }
    if (!exactId(id)) {
      const err = new Error("无法确认微博或快转关系 ID，跳过写入。");
      err.code = "BUSINESS";
      throw err;
    }
  }

  /** Set one weibo's visibility to "仅自己可见". */
  async function modifyVisible(mid, { signal, uid, waitSignal = signal }) {
    await writeLimiter.acquire(waitSignal);
    checkWriteTarget(uid, mid, waitSignal);
    const body = new URLSearchParams({ ids: String(mid), visible: "1" });
    const res = await fetch("https://weibo.com/ajax/statuses/modifyVisible", {
      method: "POST",
      headers: apiHeaders(true),
      body,
      credentials: "include",
      signal,
    });
    // Always consume the body first: Weibo puts actionable business reasons in
    // JSON even for HTTP 4xx (for example "not your own weibo!").
    const parsed = await readApiBody(res);
    if (!res.ok || !hasPositiveOk(parsed.data)) {
      const err = mutationError("modifyVisible", res, parsed, { detectNotOwn: true });
      console.error("[wbl] modifyVisible 失败:", mid, err.message);
      throw err;
    }
    return parsed.data;
  }

  /** Shared transport for both /destroy uses; callers own success semantics. */
  async function requestDestroy(id, { signal, uid, waitSignal = signal }) {
    await writeLimiter.acquire(waitSignal);
    checkWriteTarget(uid, id, waitSignal);
    const res = await fetch("https://weibo.com/ajax/statuses/destroy", {
      method: "POST",
      headers: apiHeaders(true, "application/json;charset=UTF-8"),
      body: JSON.stringify({ id: String(id) }),
      credentials: "include",
      signal,
    });
    return { res, parsed: await readApiBody(res) };
  }

  /** Cancel one quick-repost relation. `oriMid` is the relation id, not original mid. */
  async function destroyQuickRepost(oriMid, options) {
    const { res, parsed } = await requestDestroy(oriMid, options);
    if (!res.ok || !hasPositiveOk(parsed.data)) {
      const err = mutationError("destroy quick repost", res, parsed, { detectNotOwn: true });
      console.error("[wbl] 取消快转失败:", oriMid, err.message);
      throw err;
    }
    return parsed.data;
  }

  /**
   * Delete one of the user's own weibos. IRREVERSIBLE — used ONLY as an
   * explicit opt-in fallback for posts that modifyVisible permanently rejects
   * (PERM: 「此条微博暂不支持变更可见范围」). Deleting such posts verified
   * first-hand 2026-08-29 (API notes §8).
   *
   * Contract (from weibo-pro-next bundle `index-CrmZ_Ne1.js`, 4 call sites):
   *   POST /ajax/statuses/destroy   Content-Type: application/json
   *   Body: {"id":"<idstr>"}   ⚠️ id (= idstr), NOT mid; JSON ONLY —
   *   form-encoded bodies are rejected by the gateway with a plain HTML 400.
   *   Success: HTTP 200 + the deleted status object (the `ok` field may be
   *   absent entirely — verify the returned status ID in that case).
   *   Not found: {"ok":0,"message":"该微博不存在","error_code":20101}.
   */
  async function destroyStatus(id, options) {
    const { res, parsed } = await requestDestroy(id, options);
    const data = parsed.data;
    const returnedId = data?.idstr ?? data?.id;
    const matches = exactId(returnedId) === String(id);
    const confirmed = data?.ok === undefined
      ? matches && !data.message && !data.msg
      : hasPositiveOk(data) && (returnedId == null || matches);
    if (!res.ok || !confirmed || data?.error || data?.error_code) {
      const err = mutationError("destroy status", res, parsed);
      if (res.ok && err.code === "BUSINESS" && data?.ok == null) {
        err.message = "无法确认删除结果，请核对微博后重新预览。";
      }
      console.error("[wbl] destroy 删除失败:", id, err.message);
      throw err;
    }
    return parsed.data;
  }

  /**
   * Fetch one page of the user's own weibos filtered server-side by time range
   * via searchProfile. Returns data.data. Used by "时间预设"/"日期范围" filters
   * to avoid the cost of full-timeline pagination that mymblog would require.
   *
   * `page` behavior drifts: it was ignored on 2026-07-27 and worked again on
   * 2026-08-29. Callers probe it and fall back to page=1 + inclusive endtime
   * cursor when ignored. `Referer` is validated server-side but the browser
   * sets it automatically for same-origin fetch, so nothing extra is needed.
   */
  async function fetchSearchProfilePage({ uid, starttime, endtime, page }, signal) {
    await searchLimiter.acquire(signal); // searchProfile 宽松桶
    const params = new URLSearchParams({ uid, page: String(page) });
    if (starttime) params.set("starttime", String(starttime));
    if (endtime) params.set("endtime", String(endtime));
    const url = `https://weibo.com/ajax/statuses/searchProfile?${params.toString()}`;
    const res = await fetch(url, {
      headers: apiHeaders(false),
      credentials: "include",
      signal,
    });
    if (res.status === 403) {
      const e = new Error("Cookie 已过期或未登录 (HTTP 403)");
      e.code = "AUTH";
      throw e;
    }
    if (res.status === 414 || res.status === 429) {
      const e = new Error(`访问频次过快，被微博限流 (HTTP ${res.status})`);
      e.code = "RISK";
      throw e;
    }
    if (!res.ok) throw new Error(`searchProfile HTTP ${res.status}`);
    const data = await res.json();
    if (data.ok !== 1) {
      const msg = data.msg || "";
      const e = new Error(`searchProfile ok=${data.ok} ${msg}`.trim());
      if (/频次|频繁|过快|limit|too many/i.test(msg)) e.code = "RISK";
      else if (data.ok === -100 || /login|登录/i.test(msg)) e.code = "AUTH";
      else e.code = "API";
      throw e;
    }
    if (!data.data || !Array.isArray(data.data.list)) {
      throw new Error("searchProfile 响应结构异常");
    }
    return data.data;
  }

  // ===========================================================================
  // Filters (pure functions)
  // ===========================================================================

  function byDateRange(blogs, { start, end }) {
    const s = start ? start.replace(/-/g, "") : null; // YYYYMMDD
    const e = end ? end.replace(/-/g, "") : null;
    return blogs.filter((b) => {
      const day = toDayStr(parseWeiboDate(b.created_at)).replace(/-/g, "");
      if (!day) return false;
      if (s && day < s) return false;
      if (e && day > e) return false;
      return true;
    });
  }

  function byMidRange(blogs, { startMid, endMid }) {
    return blogs.filter((b) => {
      const m = statusId(b);
      if (!m) return false;
      if (startMid && cmpMid(m, startMid) < 0) return false;
      if (endMid && cmpMid(m, endMid) > 0) return false;
      return true;
    });
  }

  /**
   * Relative-time filter: lock weibos published STRICTLY before (today - N months).
   * `months` selects how far back; the cutoff is recomputed at call time, so the
   * filter is always relative to "now" (dynamic locking).
   * Matches weibos whose created_at day < cutoffDay (both as YYYYMMDD strings).
   */
  function byBeforeMonths(blogs, { months }) {
    const cutoff = cutoffDayMonthsAgo(months); // "YYYY-MM-DD"
    const cutoffNum = cutoff.replace(/-/g, ""); // "YYYYMMDD"
    return blogs.filter((b) => {
      const day = toDayStr(parseWeiboDate(b.created_at)).replace(/-/g, "");
      if (!day) return false;
      return day < cutoffNum;
    });
  }

  /**
   * "最近 N 条" must be enforced across the whole timeline, not per page.
   * Per-page slice(0, n) would skip the tail of earlier pages when N spans
   * multiple pages (or when many already-private items force further scanning).
   * Identity here; runApiMode trims with remaining = n - hits.length.
   */
  function byRecentN(blogs) {
    return blogs;
  }

  function applyFilter(blogs, cfg) {
    if (!cfg) return blogs;
    switch (cfg.type) {
      case "date":
        return byDateRange(blogs, cfg);
      case "before":
        return byBeforeMonths(blogs, cfg);
      case "mid":
        return byMidRange(blogs, cfg);
      case "recent":
        return byRecentN(blogs, cfg);
      default:
        return blogs;
    }
  }

  /** Structural equality of two filter configs (used to guard run-after-preview). */
  function sameFilterCfg(a, b) {
    if (!a || !b || a.type !== b.type) return false;
    if (Boolean(a.cancelQuickReposts) !== Boolean(b.cancelQuickReposts)) return false;
    switch (a.type) {
      case "date":
        return (a.start || "") === (b.start || "") && (a.end || "") === (b.end || "");
      case "before":
        return Number(a.months) === Number(b.months) && a.cutoffDay === b.cutoffDay;
      case "mid":
        return (a.startMid || "") === (b.startMid || "") && (a.endMid || "") === (b.endMid || "");
      case "recent":
        return Number(a.n) === Number(b.n);
      default:
        return false;
    }
  }

  // ===========================================================================
  // API executor (single source of truth for preview + run)
  // ===========================================================================

  // 预览时只统计新增条目。执行时仅在目标完成或转为跳过时扣减。
  function recordPreview(stats, item, onLog, dryRun) {
    stats.hits.push(item);
    const { mid, date: day } = item;
    if (item.action === "skip") {
      stats.skipped++;
      if (item.skipReason === "alreadyPrivate") {
        stats.privateSkipped++;
        if (stats.privateSkipped <= 3 || stats.privateSkipped % 50 === 0) {
          onLog(`跳过已锁定 ${stats.privateSkipped} 条（最近 [${mid}] ${day}）`, "muted");
        }
      } else if (item.skipReason === "quickRepostDisabled") {
        onLog(`跳过快转 [${mid}] ${day}（未启用“同时取消快转”）`, "muted");
      } else if (item.skipReason === "missingOriMid") {
        onLog(`跳过快转 [${mid}] ${day}（缺少有效的 ori_mid，无法安全取消）`, "warn");
      } else {
        onLog(`跳过 ${day} 的微博（ID 缺失、无效或超出安全整数范围）`, "warn");
      }
    } else if (item.action === "cancelQuickRepost") {
      stats.pendingCancels++;
      if (dryRun) onLog(`待取消快转 [${mid}] ${day} ${item.text.slice(0, 20)}`, "warn");
    } else {
      stats.pendingLocks++;
      if (dryRun) onLog(`待锁 [${mid}] ${day} (${item.visible}) ${item.text.slice(0, 20)}`, "hit");
    }
  }

  function updatePending(stats, item, action) {
    if (!item.completed && item.action !== "skip") return;
    if (action === "cancelQuickRepost") stats.pendingCancels--;
    else stats.pendingLocks--;
  }

  function markIncomplete(stats, page, reason) {
    stats.incomplete = true;
    stats.resumeMpage = page;
    stats.incompleteReason = reason;
  }

  // 时间线主扫和补扫共用退避与中断规则，鉴权失败和手动停止交给面板处理。
  async function readTimelinePage(params, { signal, onLog }, stats) {
    const { page } = params;
    for (let attempt = 1; attempt <= CONFIG.MAX_PAGE_RETRY; attempt++) {
      if (signal.aborted) throw new DOMException("Aborted", "AbortError");
      try {
        return await fetchBlogPage(params, signal);
      } catch (err) {
        if (err.name === "AbortError" || err.code === "AUTH") throw err;
        if (err.code === "RISK" && attempt < CONFIG.MAX_PAGE_RETRY) {
          const waitMs = pageRiskWaitMs(attempt);
          onLog(
            `mymblog 第 ${page} 页被限流，暂停 ${Math.round(waitMs / 1000)}s 后重试（${attempt}/${CONFIG.MAX_PAGE_RETRY}）...`,
            "warn"
          );
          await sleep(waitMs, signal);
          continue;
        }
        const reason = err.code === "RISK" ? "被限流" : "拉取失败";
        markIncomplete(stats, page, `时间线第 ${page} 页${reason}`);
        onLog(`${stats.incompleteReason}: ${err.message}，终止扫描。`, "error");
        return null;
      }
    }
  }

  /**
   * @param {object}   opts
   * @param {string}   opts.uid
   * @param {object}   opts.filterCfg   {type:"date"|"before"|"mid"|"recent", ...}
   * @param {boolean}  opts.dryRun      if true, never call modifyVisible
   * @param {function} opts.onLog       (msg, level) -> void
   * @param {function} opts.onProgress  (stats) -> void
   * @param {AbortSignal} opts.signal
   * @returns {Promise<object>} stats { success, skipped, failed, scanned, hits }
   */
  async function runApiMode(opts) {
    const { uid, filterCfg, dryRun, deletePerm, onLog, onProgress, signal } = opts;
    const stats = {
      success: 0,
      lockedSuccess: 0,
      cancelledSuccess: 0,
      skipped: 0,
      failed: 0,
      deleted: 0,
      scanned: 0,
      hits: [],
      pendingLocks: 0,
      pendingCancels: 0,
      privateSkipped: 0,
      incomplete: false,
      incompleteReason: "",
      resumeMpage: null,
    };
    const seenMids = new Set();
    let page = 1;
    let sinceId = null;

    onLog(
      dryRun
        ? `【预览模式】开始扫描（不会修改任何微博）... 筛选: ${filterCfg.type}`
        : `【执行模式】开始批量设为仅自己可见 ... 筛选: ${filterCfg.type}`,
      "info"
    );

    while (page <= CONFIG.MAX_PAGES_FALLBACK) {
      const pageData = await readTimelinePage({ uid, page, sinceId }, opts, stats);
      if (!pageData) break;

      const list = pageData.list || [];
      if (list.length === 0) {
        onLog(`已扫描全部微博（第 ${page} 页为空），结束。`, "info");
        break;
      }

      // 先去重再计入最近 N 条。仅在逐条处理时更新进度，停止时不计入未处理的页尾。
      const matched = new Set(applyFilter(list, filterCfg));
      for (const blog of list) {
        if (filterCfg.type === "recent" && stats.hits.length >= filterCfg.n) break;
        const key = previewKey(blog, uid);
        if (key && seenMids.has(key)) continue;
        if (key) seenMids.add(key);
        if (!matched.has(blog)) {
          stats.scanned++;
          continue;
        }
        await yieldToRender();
        if (signal.aborted) throw new DOMException("Aborted", "AbortError");
        stats.scanned++;
        const preview = makePreviewItem(blog, uid, Boolean(filterCfg.cancelQuickReposts));
        recordPreview(stats, preview, onLog, dryRun);
        if (dryRun || preview.action === "skip") {
          onProgress({ ...stats });
          continue;
        }

        const { mid, date: day, action } = preview;
        // Real execution with retry + backoff
        let done = false;
        for (let attempt = 1; attempt <= CONFIG.MAX_RETRY; attempt++) {
          if (signal.aborted) throw new DOMException("Aborted", "AbortError");
          try {
            onLog(`处理中 [${mid}] 尝试 ${attempt}/${CONFIG.MAX_RETRY}`, "info");
            if (preview.action === "cancelQuickRepost") await destroyQuickRepost(preview.actionId, opts);
            else await modifyVisible(preview.actionId, opts);
            stats.success++;
            preview.completed = true;
            if (preview.action === "cancelQuickRepost") {
              stats.cancelledSuccess++;
              onLog(`✓ 已取消快转 [${mid}] ${day}`, "success");
            } else {
              stats.lockedSuccess++;
              preview.isPrivate = true;
              onLog(`✓ 已锁定 [${mid}] ${day}`, "success");
            }
            done = true;
            break;
          } catch (err) {
            if (err.name === "AbortError") throw err;
            if (err.code === "AUTH") {
              onLog(`鉴权失败，终止: ${err.message}`, "error");
              throw err;
            }
            if (err.code === "NOT_OWN") {
              preview.action = "skip";
              preview.skipReason = "notOwn";
              stats.skipped++;
              onLog(`跳过 [${mid}]：非本人微博，不支持修改可见性`, "muted");
              done = true;
              break;
            }
            if (err.code === "BUSINESS") {
              preview.action = "skip";
              preview.skipReason = "businessRejected";
              onLog(`✗ 业务拒绝 [${mid}]: ${err.message}（不重试）`, "error");
              break;
            }
            if (err.code === "RISK") {
              // Rate-limited: needs a long pause, not a short backoff.
              if (attempt >= CONFIG.MAX_RETRY) {
                onLog(`✗ 风控/失败 [${mid}]: ${err.message}（已达最大重试）`, "error");
                break;
              }
              onLog(
                `限流 [${mid}]，暂停 ${CONFIG.RATE_LIMITED_WAIT_MS / 1000}s 后重试（${attempt}/${CONFIG.MAX_RETRY}）`,
                "warn"
              );
              await sleep(CONFIG.RATE_LIMITED_WAIT_MS, signal);
              continue;
            }
            // PERM：服务端永久拒绝（该微博类型不支持变更可见范围），重试必然失败。
            // 删除兜底（面板显式勾选，不可逆）：改调 destroy 直接删除。
            if (err.code === "PERM") {
              if (deletePerm && action === "lock") {
                try {
                  onLog(`🗑 不支持变更，改删除 [${mid}] ...`, "warn");
                  await destroyStatus(mid, opts);
                  stats.deleted++;
                  preview.isPrivate = true;
                  preview.completed = true;
                  onLog(`🗑 已删除 [${mid}] ${day}（不支持变更可见范围，不可恢复）`, "success");
                  done = true;
                } catch (dErr) {
                  if (dErr.name === "AbortError") throw dErr;
                  if (dErr.code === "AUTH") {
                    onLog(`鉴权失败，终止: ${dErr.message}`, "error");
                    throw dErr;
                  }
                  onLog(`✗ 删除失败 [${mid}]: ${dErr.message}`, "error");
                }
              } else {
                onLog(`✗ 不支持变更 [${mid}]: ${err.message}（不重试）`, "error");
              }
              break;
            }
            const wait = CONFIG.RETRY_BASE_WAIT_MS * Math.pow(2, attempt - 1);
            onLog(`重试 [${mid}] ${err.message}，${wait / 1000}s 后重试`, "warn");
            await sleep(wait, signal);
          }
        }
        if (!done) stats.failed++;
        updatePending(stats, preview, action);

        onProgress({ ...stats });
        // Human-like jitter on top of the window limiter, so request gaps
        // aren't perfectly regular (regularity is itself a bot signal).
        await sleep(randomDelayMs(1.0), signal);
      }

      if (matched.size < list.length) onProgress({ ...stats });

      // "最近 N 条": stop once we have N timeline items (private ones count toward N).
      if (filterCfg.type === "recent" && stats.hits.length >= filterCfg.n) {
        onLog(`已达「最近 ${filterCfg.n} 条」目标，停止扫描。`, "info");
        break;
      }

      sinceId = pageData.since_id;
      if (typeof sinceId === "number" && !Number.isSafeInteger(sinceId)) {
        // 不传已被舍入的游标，下一页沿用补扫的 page 翻页方式。
        sinceId = null;
      } else if (!sinceId) {
        onLog(`无 since_id，结束扫描。`, "info");
        break;
      }
      page++;
      // No extra sleep here: timelineLimiter + 页间隙 inside fetchBlogPage
      // already paces pagination.
    }

    if (page > CONFIG.MAX_PAGES_FALLBACK) {
      markIncomplete(stats, page, "时间线扫描已达到页数上限");
    }
    if (!dryRun) {
      onLog(
        `执行结束 — 成功 ${stats.success} · 已删 ${stats.deleted} · 跳过 ${stats.skipped} · 失败 ${stats.failed} · 待锁 ${countLockable(stats.hits)} · 待取消 ${countCancelable(stats.hits)}`,
        "summary"
      );
    }
    return stats;
  }

  /**
   * Preview collector for time-range filters ("时间预设"/"日期范围"). Uses the
   * searchProfile endpoint so the server does the date filtering — far fewer
   * requests than mymblog full-pagination + client-side filter.
   *
   * Stats/hits shape matches runApiMode so lockByIds reuses them unchanged.
   * Always behaves as a dry-run collector (real locking is lockByIds's job).
   *
   * Pagination (re-verified 2026-08-29 via live searchProfile):
   *   - `page` currently works but has drifted before. Fetch bounded page waves
   *     and compare page 1/2 id sequences; if they match, fall back to page=1.
   *   - A single query bottoms out around 1000 items, so every page window still
   *     shrinks `endtime` inclusively to walk deeper history.
   *   - data.total 不可信（2026-08-29 实测）：大时间窗下是饱和近似值（~1000±10，
   *     数值还会抖动），与窗口真实命中数脱钩（实测仅 47 条的窗口报 total=1007；
   *     按相同游标走法收出 1242+ 条唯一 mid 仍未到底，total 仍报 1007）。禁止用
   *     hits.length >= total 做早停；终止只靠空列表 / 本段无新 mid / 游标低于
   *     starttime / MAX_PAGES_FALLBACK / 用户停止。
   *   - 游标含边界推进（curEnd = oldestEpoch，不再 -1）：同秒组被 50 条分页
   *     边界切开时，余下帖子能在下一段取回（seenMids 去重）。
   *   - `已扫描` counts unique mids only (not raw list.length across slices).
   *   - mymblog 兜底（2026-08-29 实测）：searchProfile 索引对深历史覆盖不全
   *     （本账号 ~4821 条/2010-04 见底，服务端多索引不一致），索引扫描结束后，
   *     即使遇到越界结果也要切换 mymblog 全量时间线
   *     （~20 条/页，page 可冷跳，空页 = 账号真正到底）补收窗口内剩余微博。
   *
   * @param {object} opts
   * @param {string}  opts.uid
   * @param {number}  [opts.starttime]  unix sec; omit = no lower bound
   * @param {number}  opts.endtime      unix sec
   * @param {boolean} [opts.endExclusive] 时间预设严格排除截止日零点
   * @param {number}  opts.concurrency  page-wave size (1~3)
   * @param {function} opts.onLog
   * @param {function} opts.onProgress
   * @param {AbortSignal} opts.signal
   * @returns {Promise<object>} stats
   */
  async function runApiModeSearchProfile(opts) {
    const { uid, starttime, endtime, cancelQuickReposts, onLog, onProgress, signal } = opts;
    const concurrency = Math.max(1, Math.min(CONFIG.CONCURRENCY, Math.floor(opts.concurrency) || CONFIG.CONCURRENCY));
    const stats = {
      success: 0,
      lockedSuccess: 0,
      cancelledSuccess: 0,
      skipped: 0,
      failed: 0,
      deleted: 0,
      scanned: 0,
      hits: [],
      pendingLocks: 0,
      pendingCancels: 0,
      privateSkipped: 0,
      incomplete: false,
      incompleteReason: "",
      resumeMpage: null,
    };
    const seenMids = new Set();
    let curEnd = endtime;
    let windowNo = 0;
    let fetchedPages = 0;
    let pageMode = "unknown"; // unknown | active | ignored (for this scan only)
    let probePageOneIds = null;

    function postEpoch(blog) {
      const date = parseWeiboDate(blog.created_at);
      return date ? Math.floor(date.getTime() / 1000) : null;
    }

    // 搜索与时间线都按用户选择的原始区间复核，分页游标仅用于请求。
    function collectPreview(blog, epoch) {
      if (epoch == null || (starttime != null && epoch < starttime)) return false;
      if (opts.endExclusive ? epoch >= endtime : epoch > endtime) return false;
      const key = previewKey(blog, uid);
      if (key && seenMids.has(key)) return false;
      if (key) seenMids.add(key);
      stats.scanned++;
      const preview = makePreviewItem(blog, uid, Boolean(cancelQuickReposts));
      recordPreview(stats, preview, onLog, true);
      onProgress({ ...stats });
      return Boolean(key);
    }

    onLog(
      `【预览模式】用 searchProfile 按时间服务端筛选（不会修改任何微博）...` +
        (starttime ? ` 区间: ${starttime}~${endtime}` : ` 截止: ${endtime}`),
      "info"
    );

    /** One searchProfile page with the existing page-level RISK retry policy. */
    async function fetchWindowPage(page) {
      for (let attempt = 1; attempt <= CONFIG.MAX_PAGE_RETRY; attempt++) {
        if (signal.aborted) throw new DOMException("Aborted", "AbortError");
        try {
          return await fetchSearchProfilePage({ uid, starttime, endtime: curEnd, page }, signal);
        } catch (err) {
          if (err.name === "AbortError" || err.code === "AUTH") throw err;
          if (err.code === "RISK" && attempt < CONFIG.MAX_PAGE_RETRY) {
            onLog(
              `searchProfile 第 ${windowNo} 轮第 ${page} 页被限流: ${err.message}，暂停 ${CONFIG.RATE_LIMITED_WAIT_MS / 1000}s 后重试（${attempt}/${CONFIG.MAX_PAGE_RETRY}）...`,
              "warn"
            );
            await sleep(CONFIG.RATE_LIMITED_WAIT_MS, signal);
            continue;
          }
          throw err;
        }
      }
      throw new Error(`searchProfile 第 ${windowNo} 轮第 ${page} 页超过重试上限`);
    }

    let searchFailed = false;
    while (fetchedPages < CONFIG.MAX_PAGES_FALLBACK) {
      if (signal.aborted) throw new DOMException("Aborted", "AbortError");
      windowNo++;
      let pageStart = 1;
      let windowNewCount = 0;
      let windowOldestEpoch = null;
      let windowHadRawItems = false;

      while (
        pageStart <= CONFIG.SEARCH_PAGES_PER_WINDOW &&
        fetchedPages < CONFIG.MAX_PAGES_FALLBACK
      ) {
        if (signal.aborted) throw new DOMException("Aborted", "AbortError");

        // page 被忽略后，每个 endtime 窗口只发 page=1；否则固定波次最多 N 页。
        const pages = [];
        if (pageMode === "ignored") {
          pages.push(1);
        } else {
          const remainingInWindow = CONFIG.SEARCH_PAGES_PER_WINDOW - pageStart + 1;
          const remainingOverall = CONFIG.MAX_PAGES_FALLBACK - fetchedPages;
          const waveSize = Math.min(concurrency, remainingInWindow, remainingOverall);
          for (let offset = 0; offset < waveSize; offset++) pages.push(pageStart + offset);
        }
        fetchedPages += pages.length;

        // 波次大小已由 pages 限制；allSettled 确保 AUTH/Abort 前已启动页全部收尾。
        const settled = await Promise.allSettled(
          pages.map(async (page) => {
            try {
              return { page, data: await fetchWindowPage(page) };
            } catch (err) {
              err.wblPage = page;
              throw err;
            }
          })
        );

        const rejected = settled.filter((result) => result.status === "rejected");
        if (rejected.length) {
          const fatal = rejected.find(
            (result) => result.reason?.name === "AbortError" || result.reason?.code === "AUTH"
          );
          if (fatal) throw fatal.reason;
          for (const result of rejected) {
            const page = result.reason?.wblPage || "?";
            onLog(
              `searchProfile 第 ${windowNo} 轮第 ${page} 页拉取失败: ${result.reason?.message || result.reason}，改用时间线补扫。`,
              "error"
            );
          }
          searchFailed = true;
          break;
        }

        const pageResults = settled
          .map((result) => result.value)
          .sort((a, b) => a.page - b.page);

        // 首次拿到 page 1/2 后只判断一次。两页非空且 id 序列完全相同，说明
        // 服务端又忽略了 page；当前波次只消费 page 1，后续窗口固定 page=1。
        if (pageMode === "unknown") {
          const pageOne = pageResults.find((result) => result.page === 1);
          if (pageOne) probePageOneIds = (pageOne.data.list || []).map(statusId);
          const pageTwo = pageResults.find((result) => result.page === 2);
          if (pageTwo && probePageOneIds != null) {
            const pageTwoIds = (pageTwo.data.list || []).map(statusId);
            const sameIds =
              probePageOneIds.length > 0 &&
              probePageOneIds.length === pageTwoIds.length &&
              probePageOneIds.every((id, index) => id === pageTwoIds[index]);
            pageMode = sameIds ? "ignored" : "active";
            onLog(
              sameIds
                ? "检测到 searchProfile 忽略 page，本次扫描已退回 page=1 时间游标模式。"
                : "searchProfile 多页序列不同，启用有界页波次扫描。",
              sameIds ? "warn" : "muted"
            );
          }
        }

        // 游标必须看本波全部原始返回项（包括边界重复项），不能只看新 mid。
        let waveRawCount = 0;
        for (const result of pageResults) {
          for (const blog of result.data.list || []) {
            waveRawCount++;
            windowHadRawItems = true;
            const epoch = postEpoch(blog);
            if (epoch != null && (windowOldestEpoch == null || epoch < windowOldestEpoch)) {
              windowOldestEpoch = epoch;
            }
          }
        }

        // page 被忽略的探测波只消费 page 1；concurrency=1 时 page 1 已在前一波消费，
        // 当前 page 2 波自然不再消费。seenMids 仍是跨页/跨窗口的最终防线。
        const consumableResults =
          pageMode === "ignored"
            ? pageResults.filter((result) => result.page === 1)
            : pageResults;
        let waveNewCount = 0;
        await yieldToRender();
        for (const result of consumableResults) {
          for (const blog of result.data.list || []) {
            await yieldToRender();
            if (signal.aborted) throw new DOMException("Aborted", "AbortError");

            if (collectPreview(blog, postEpoch(blog))) {
              waveNewCount++;
              windowNewCount++;
            }
          }
        }

        if (pageMode === "ignored") break;
        if (waveRawCount === 0 || waveNewCount === 0) break;
        pageStart += pages.length;
      }

      if (searchFailed) break;
      if (!windowHadRawItems) {
        onLog(`searchProfile 第 ${windowNo} 轮为空，结束时间索引扫描。`, "info");
        break;
      }
      if (windowNewCount === 0) {
        onLog("searchProfile 本轮无新增命中，结束时间索引扫描。", "info");
        break;
      }
      if (windowOldestEpoch == null) {
        onLog(`无法继续推进时间游标，结束扫描。`, "info");
        break;
      }
      // 含边界推进（curEnd = oldestEpoch，不再 -1）：若 50 条分页边界恰好切开
      // 同一秒发布的多条微博，-1 会让余下同秒帖子既不在本段也不在下段，被静默
      // 跳过；含边界推进时下一段必然带回它们（seenMids 去重，重复边界条目不会
      // 重复收集，stats.scanned 本来就只计新 mid）。代价是每段最多多带 1-2 条
      // 已见条目；窗口取空后由空列表或上面 newCount===0 终止，最多多花一次
      // 收尾请求，正确性优先。
      const nextEnd = windowOldestEpoch;
      if (nextEnd > curEnd) {
        onLog(`无法继续推进时间游标，结束扫描。`, "info");
        break;
      }
      if (starttime != null && nextEnd < starttime) {
        // 越界结果不能证明搜索已覆盖整个日期范围，仍由时间线补扫。
        onLog("搜索结果早于起始时间，转入时间线补扫。", "warn");
        break;
      }
      curEnd = nextEnd;
    }

    if (!searchFailed && fetchedPages >= CONFIG.MAX_PAGES_FALLBACK) {
      onLog(`searchProfile 已达到 ${CONFIG.MAX_PAGES_FALLBACK} 页安全上限，转入兜底扫描。`, "warn");
    }

    // 搜索结果无法证明时间线前几页没有缺口。逐页补扫，由 seenMids 排除重复。
    onLog("从时间线第 1 页开始补扫，已命中的微博会自动去重。", "info");
    let mpage = 1;
    for (; mpage <= CONFIG.MAX_PAGES_FALLBACK; mpage++) {
      const mData = await readTimelinePage({ uid, page: mpage }, opts, stats);
      if (!mData) break;
      const mList = mData.list;
      if (mList.length === 0) {
        onLog("mymblog 空页，全量时间线已到账号最早，扫描结束。", "info");
        break;
      }

      // 置顶微博可能早于同页其他微博，只有整页都早于下界时才结束。
      let allBeforeStart = starttime != null;
      for (const blog of mList) {
        await yieldToRender();
        if (signal.aborted) throw new DOMException("Aborted", "AbortError");
        const epoch = postEpoch(blog);
        if (epoch == null || epoch >= starttime) allBeforeStart = false;
        collectPreview(blog, epoch);
      }
      if (allBeforeStart) {
        onLog("mymblog 已越过起始时间，补扫结束。", "info");
        break;
      }
      if (mpage % 25 === 0) onLog(`mymblog 补扫进行中：第 ${mpage} 页，已扫描 ${stats.scanned}`, "muted");
    }
    if (mpage > CONFIG.MAX_PAGES_FALLBACK) {
      markIncomplete(stats, mpage, "时间线补扫已达到页数上限");
    }
    return stats;
  }

  /**
   * Consume a finite list with a fixed number of workers. AUTH stops assigning
   * new items; Abort also stops the pool. `allSettled` keeps the caller busy
   * until every worker that was already started has finished unwinding.
   */
  async function runWorkerPool(items, concurrency, signal, workerFn) {
    const workerCount = Math.min(
      items.length,
      Math.max(1, Math.min(CONFIG.CONCURRENCY, Math.floor(concurrency) || CONFIG.CONCURRENCY))
    );
    let nextIndex = 0;
    let fatalError = null;

    async function worker() {
      while (true) {
        if (fatalError) return;
        if (signal.aborted) {
          if (!fatalError) fatalError = new DOMException("Aborted", "AbortError");
          return;
        }

        // JS runs this claim synchronously, so workers cannot receive the same item.
        const index = nextIndex++;
        if (index >= items.length) return;
        try {
          await workerFn(items[index], index);
        } catch (err) {
          if (err.name === "AbortError" || err.code === "AUTH") {
            if (!fatalError) fatalError = err;
            return;
          }
          // Programming/unexpected failures are surfaced after every worker
          // settles; normal API/RISK/PERM failures are handled inside workerFn.
          throw err;
        }
      }
    }

    const settled = await Promise.allSettled(
      Array.from({ length: workerCount }, () => worker())
    );
    if (fatalError) throw fatalError;
    const rejected = settled.find((result) => result.status === "rejected");
    if (rejected) throw rejected.reason;
  }

  /**
   * Execute previewed actions without a second scan: all locks first, then all
   * quick-repost cancellations. Completed items remain in the snapshot but are
   * not requested again if the user presses「执行」a second time.
   *
   * Already-private items (preview snapshot) are bulk-counted into `skipped`
   * once at start — not walked one-by-one. Per-item "跳过" logs were already
   * emitted during preview; re-walking thousands of skips with yieldToRender
   * made "完成" hang long after real locks finished.
   *
   * isPrivate is the PREVIEW value, not re-fetched at run time; if you change a
   * post's visibility manually between preview and run, that is NOT re-checked.
   *
   * @param {Array<{mid:string, actionId:string, action:string, completed:boolean, date?:string}>} hits
   */
  async function lockByIds(hits, { uid, onLog, onProgress, signal, deletePerm, concurrency }) {
    const stats = {
      success: 0,
      lockedSuccess: 0,
      cancelledSuccess: 0,
      skipped: 0,
      failed: 0,
      deleted: 0,
      scanned: hits.length,
      hits,
    };
    const toLock = [];
    const toCancel = [];
    for (const item of hits) {
      if (isPreviewLockable(item)) toLock.push(item);
      else if (isPreviewCancelable(item)) toCancel.push(item);
      else stats.skipped++;
    }
    stats.pendingLocks = toLock.length;
    stats.pendingCancels = toCancel.length;
    onLog(
      `— 执行开始（真实修改，并发完成顺序可能不同），待锁 ${toLock.length} 条，待取消快转 ${toCancel.length} 条` +
        (stats.skipped ? `，自动跳过 ${stats.skipped} 条` : "") +
        ` —`,
      "info"
    );
    onProgress({ ...stats });

    // 手动停止同时中止 fetch 和等待。鉴权失败只取消派发及退避，已发送的写入仍需收尾。
    const dispatch = new AbortController();
    const waitSignal = dispatch.signal;
    const writeOptions = { signal, uid, waitSignal };
    const stopDispatch = () => dispatch.abort();
    if (signal.aborted) stopDispatch();
    else signal.addEventListener("abort", stopDispatch, { once: true });
    let authError = null;
    function stopOnAuth(err) {
      if (!authError) {
        authError = err;
        stopDispatch();
        onLog(`鉴权失败，终止: ${err.message}`, "error");
      }
      throw authError;
    }

    async function executeOne(item, action) {
      if (waitSignal.aborted) throw new DOMException("Aborted", "AbortError");
      await yieldToRender();
      const mid = String(item.mid);
      const actionId = action === "lock" ? item.mid : item.actionId;
      const day = item.date || "";
      const verb = action === "lock" ? "锁定" : "取消快转";
      let outcome = "failed";

      for (let attempt = 1; attempt <= CONFIG.MAX_RETRY; attempt++) {
        if (waitSignal.aborted) throw new DOMException("Aborted", "AbortError");
        try {
          onLog(`${verb}处理中 [${mid}] 尝试 ${attempt}/${CONFIG.MAX_RETRY}`, "info");
          if (action === "lock") await modifyVisible(actionId, writeOptions);
          else await destroyQuickRepost(actionId, writeOptions);

          stats.success++;
          item.completed = true;
          if (action === "lock") {
            stats.lockedSuccess++;
            item.isPrivate = true;
            onLog(`✓ 已锁定 [${mid}] ${day}`, "success");
          } else {
            stats.cancelledSuccess++;
            onLog(`✓ 已取消快转 [${mid}] ${day}`, "success");
          }
          outcome = "success";
          break;
        } catch (err) {
          if (err.name === "AbortError") throw err;
          if (err.code === "AUTH") stopOnAuth(err);
          if (err.code === "NOT_OWN") {
            item.action = "skip";
            item.skipReason = "notOwn";
            stats.skipped++;
            onLog(`跳过${verb} [${mid}]：非本人微博`, "muted");
            outcome = "skipped";
            break;
          }
          if (err.code === "PERM") {
            if (deletePerm && action === "lock") {
              for (let deleteAttempt = 1; deleteAttempt <= CONFIG.MAX_RETRY; deleteAttempt++) {
                if (waitSignal.aborted) throw new DOMException("Aborted", "AbortError");
                try {
                  onLog(`🗑 不支持变更，改删除 [${mid}] 尝试 ${deleteAttempt}/${CONFIG.MAX_RETRY} ...`, "warn");
                  await destroyStatus(actionId, writeOptions);
                  stats.deleted++;
                  item.isPrivate = true;
                  item.completed = true;
                  outcome = "success";
                  onLog(`🗑 已删除 [${mid}] ${day}（不支持变更可见范围，不可恢复）`, "success");
                  break;
                } catch (dErr) {
                  if (dErr.name === "AbortError") throw dErr;
                  if (dErr.code === "AUTH") stopOnAuth(dErr);
                  if (dErr.code === "BUSINESS") {
                    item.action = "skip";
                    item.skipReason = "deleteRejected";
                    onLog(`✗ 删除失败 [${mid}]: ${dErr.message}（不重试）`, "error");
                    break;
                  }
                  if (deleteAttempt >= CONFIG.MAX_RETRY) {
                    onLog(`✗ 删除失败 [${mid}]: ${dErr.message}（已达最大重试）`, "error");
                    break;
                  }
                  if (dErr.code === "RISK") {
                    onLog(
                      `删除限流 [${mid}]，暂停 ${CONFIG.RATE_LIMITED_WAIT_MS / 1000}s 后重试（${deleteAttempt}/${CONFIG.MAX_RETRY}）`,
                      "warn"
                    );
                    await sleep(CONFIG.RATE_LIMITED_WAIT_MS, waitSignal);
                    continue;
                  }
                  const deleteWait = CONFIG.RETRY_BASE_WAIT_MS * Math.pow(2, deleteAttempt - 1);
                  onLog(`删除重试 [${mid}] ${dErr.message}，${deleteWait / 1000}s 后重试`, "warn");
                  await sleep(deleteWait, waitSignal);
                }
              }
            } else {
              onLog(`✗ 不支持变更 [${mid}]: ${err.message}（不重试）`, "error");
            }
            break;
          }
          if (err.code === "BUSINESS") {
            // Deterministic business refusals are not retried now or on a
            // second run, but remain failures in this execution summary.
            item.action = "skip";
            item.skipReason = "businessRejected";
            onLog(`✗ ${verb}失败 [${mid}]：${err.message}（业务拒绝，不重试）`, "error");
            break;
          }
          if (err.code === "RISK") {
            if (attempt >= CONFIG.MAX_RETRY) {
              onLog(`✗ 风控/失败 [${mid}]: ${err.message}（已达最大重试）`, "error");
              break;
            }
            onLog(
              `限流 [${mid}]，暂停 ${CONFIG.RATE_LIMITED_WAIT_MS / 1000}s 后重试（${attempt}/${CONFIG.MAX_RETRY}）`,
              "warn"
            );
            await sleep(CONFIG.RATE_LIMITED_WAIT_MS, waitSignal);
            continue;
          }
          if (attempt >= CONFIG.MAX_RETRY) {
            onLog(`✗ ${verb}失败 [${mid}]: ${err.message}（已达最大重试）`, "error");
            break;
          }
          const wait = CONFIG.RETRY_BASE_WAIT_MS * Math.pow(2, attempt - 1);
          onLog(`重试${verb} [${mid}] ${err.message}，${wait / 1000}s 后重试`, "warn");
          await sleep(wait, waitSignal);
        }
      }
      if (outcome === "failed") stats.failed++;
      updatePending(stats, item, action);

      onProgress({ ...stats });
      await sleep(randomDelayMs(1.0), waitSignal);
    }

    try {
      await runWorkerPool(toLock, concurrency, waitSignal, (item) => executeOne(item, "lock"));
      await runWorkerPool(toCancel, concurrency, waitSignal, (item) =>
        executeOne(item, "cancelQuickRepost")
      );
    } catch (err) {
      // 其他 worker 可能先从等待中收到 AbortError，保留最初的鉴权错误。
      throw authError || err;
    } finally {
      signal.removeEventListener("abort", stopDispatch);
    }

    onLog(
      `完成 — 锁定成功 ${stats.lockedSuccess} · 取消成功 ${stats.cancelledSuccess} · 已删 ${stats.deleted} · 跳过 ${stats.skipped} · 失败 ${stats.failed}`,
      "summary"
    );
    return stats;
  }

  // ===========================================================================
  // UI (Shadow DOM)
  // ===========================================================================

  const PANEL_ID = "__weibo_batch_locker_host__";

  function createPanel() {
    if (document.getElementById(PANEL_ID)) return;

    const host = document.createElement("div");
    host.id = PANEL_ID;
    host.style.cssText =
      "all:initial;position:fixed;top:80px;right:24px;z-index:2147483647;";
    document.body.appendChild(host);

    const root = host.attachShadow({ mode: "open" });
    root.innerHTML = STYLE + BUILD_PANEL_HTML();

    // --- wire up state ---
    const state = {
      mode: "idle", // idle | previewing | running
      abortCtrl: null,
      lastPreview: null, // { uid, hits, filterCfg, at, incomplete }
    };

    const $ = (sel) => root.querySelector(sel);
    const els = {
      filterRadios: Array.from(root.querySelectorAll('input[name="wbl-filter"]')),
      filterPanels: {
        date: $("#wbl-date-panel"),
        before: $("#wbl-before-panel"),
        mid: $("#wbl-mid-panel"),
        recent: $("#wbl-recent-panel"),
      },
      concurrency: $("#wbl-concurrency"),
      cancelQuickReposts: $("#wbl-cancel-quick-reposts"),
      rateSearch: $("#wbl-rate-search"),
      rateTimeline: $("#wbl-rate-timeline"),
      previewBtn: $("#wbl-preview"),
      runBtn: $("#wbl-run"),
      stopBtn: $("#wbl-stop"),
      clearBtn: $("#wbl-clear"),
      minimizeBtn: $("#wbl-min"),
      body: $("#wbl-body"),
      counts: {
        success: $("#wbl-c-success"),
        deleted: $("#wbl-c-deleted"),
        skipped: $("#wbl-c-skipped"),
        failed: $("#wbl-c-failed"),
        scanned: $("#wbl-c-scanned"),
        hits: $("#wbl-c-hits"),
        cancel: $("#wbl-c-cancel"),
      },
      log: $("#wbl-log"),
      uidHint: $("#wbl-uid"),
    };

    // uid: re-read on each action + SPA route change (weibo is SPA)
    let lastUidHint = undefined; // undefined = never set; null = shown as unknown
    function refreshUidHint(opts) {
      const quiet = opts && opts.quiet;
      const uid = getUid();
      els.uidHint.textContent = uid
        ? `当前 UID: ${uid}`
        : "未识别 UID（请确认已登录，或打开 /u/<你的uid>）";
      // Log only on transition unknown → known (avoid SPA spam)
      if (!quiet && uid && lastUidHint !== uid && (lastUidHint === null || lastUidHint === undefined)) {
        if (lastUidHint === null) log(`已识别 UID: ${uid}`, "info");
      }
      lastUidHint = uid;
      return uid;
    }
    refreshUidHint({ quiet: true });
    host.addEventListener("wbl:routechange", () => {
      refreshUidHint();
      if (state.lastPreview && state.lastPreview.uid !== getLoginUid()) {
        clearPreview();
        log("登录账号已变化，请重新预览。", "warn");
      }
    });

    // filter switching
    function currentFilterCfg() {
      const type = els.filterRadios.find((r) => r.checked)?.value || "recent";
      const cancelQuickReposts = Boolean(els.cancelQuickReposts.checked);
      if (type === "date") {
        return {
          type: "date",
          cancelQuickReposts,
          start: $("#wbl-date-start").value.trim(),
          end: $("#wbl-date-end").value.trim(),
        };
      }
      if (type === "before") {
        return {
          type: "before",
          cancelQuickReposts,
          months: parseInt($("#wbl-before-months").value, 10) || 1,
          cutoffDay: refreshBeforeCutoff(),
        };
      }
      if (type === "mid") {
        return {
          type: "mid",
          cancelQuickReposts,
          startMid: $("#wbl-mid-start").value.trim(),
          endMid: $("#wbl-mid-end").value.trim(),
        };
      }
      return {
        type: "recent",
        cancelQuickReposts,
        n: $("#wbl-recent-n").valueAsNumber,
      };
    }
    function syncFilterPanels() {
      const type = els.filterRadios.find((r) => r.checked)?.value || "recent";
      Object.entries(els.filterPanels).forEach(([k, el]) => {
        el.style.display = k === type ? "" : "none";
      });
    }
    els.filterRadios.forEach((r) => r.addEventListener("change", syncFilterPanels));
    syncFilterPanels();

    // "时间预设": show the dynamically computed cutoff day next to the dropdown.
    const beforeCutoffEl = $("#wbl-before-cutoff");
    const beforeMonthsEl = $("#wbl-before-months");
    function refreshBeforeCutoff() {
      const m = parseInt(beforeMonthsEl.value, 10) || 1;
      const day = cutoffDayMonthsAgo(m);
      beforeCutoffEl.textContent = `（锁定早于 ${day} 的微博）`;
      return day;
    }
    beforeMonthsEl.addEventListener("change", refreshBeforeCutoff);
    refreshBeforeCutoff();

    // Snapshot runtime knobs once per action; running inputs are disabled, so
    // page waves / workers cannot change size halfway through an operation.
    function readRuntimeCfg() {
      const clampInput = (el, min, max, fallback) => {
        const parsed = parseInt(el.value, 10);
        const value = Math.max(min, Math.min(max, Number.isFinite(parsed) ? parsed : fallback));
        el.value = String(value);
        return value;
      };
      const concurrency = clampInput(els.concurrency, 1, CONFIG.CONCURRENCY, CONFIG.CONCURRENCY);
      const rateSearch = clampInput(els.rateSearch, 1, 15, CONFIG.RATE_MAX_SEARCH);
      const rateTimeline = clampInput(els.rateTimeline, 1, 15, CONFIG.RATE_MAX_TIMELINE);
      searchLimiter.setMax(rateSearch);
      timelineLimiter.setMax(rateTimeline);
      return { concurrency, rateSearch, rateTimeline };
    }

    function logRuntimeCfg(runtimeCfg) {
      const pendingLiveVerification =
        runtimeCfg.rateSearch === CONFIG.RATE_MAX_SEARCH
          ? "；搜索 15 次额度仅 Python 参考版实测，Tampermonkey 待验证"
          : "";
      log(
        `运行参数：并发上限 ${runtimeCfg.concurrency} · 搜索每 10 秒最多 ${runtimeCfg.rateSearch} 次 · 时间线每 10 秒最多 ${runtimeCfg.rateTimeline} 次 · 写桶固定 ${CONFIG.RATE_MAX_WRITE}/10s${pendingLiveVerification}`,
        pendingLiveVerification ? "warn" : "info"
      );
    }

    // logging
    function log(msg, level) {
      const line = document.createElement("div");
      line.className = `wbl-log-line wbl-${level || "info"}`;
      const ts = new Date().toLocaleTimeString();
      line.textContent = `[${ts}] ${msg}`;
      els.log.appendChild(line);
      els.log.scrollTop = els.log.scrollHeight;
      // cap log size
      while (els.log.children.length > 500) els.log.removeChild(els.log.firstChild);
    }
    function setCounts(stats) {
      if (!stats) return;
      els.counts.success.textContent = stats.success;
      els.counts.deleted.textContent = stats.deleted || 0;
      els.counts.skipped.textContent = stats.skipped;
      els.counts.failed.textContent = stats.failed;
      els.counts.scanned.textContent = stats.scanned;
      els.counts.hits.textContent = stats.pendingLocks ?? 0;
      els.counts.cancel.textContent = stats.pendingCancels ?? 0;
    }

    function setMode(mode) {
      state.mode = mode;
      const busy = mode === "previewing" || mode === "running";
      els.previewBtn.disabled = busy;
      els.runBtn.disabled = busy;
      els.stopBtn.disabled = !busy;
      els.clearBtn.disabled = busy;
      root.querySelectorAll("input, select").forEach((i) => (i.disabled = busy));
    }

    function clearPreview() {
      state.lastPreview = null;
      setCounts({ success: 0, deleted: 0, skipped: 0, failed: 0, scanned: 0, hits: [] });
    }

    function validateCfg(cfg, uid) {
      if (!uid || uid !== getProfileUid()) return "请确认已登录微博，并打开自己的个人主页。";
      if (!getXsrfToken()) return "读取不到 XSRF-TOKEN，请确认已登录 weibo.com。";
      if (cfg.type === "recent" && (!Number.isSafeInteger(cfg.n) || cfg.n < 1))
        return "最近 N 条的数量必须是正整数。";
      if (cfg.type === "date") {
        const dRe = /^\d{4}-\d{2}-\d{2}$/;
        if (!cfg.start && !cfg.end) return "请至少填写起始或结束日期。";
        if (cfg.start && !dRe.test(cfg.start)) return "起始日期格式应为 YYYY-MM-DD";
        if (cfg.end && !dRe.test(cfg.end)) return "结束日期格式应为 YYYY-MM-DD";
        if (cfg.start && cfg.end && cfg.start > cfg.end) return "起始日期不能晚于结束日期";
      }
      if (cfg.type === "mid") {
        if (cfg.startMid && !/^\d+$/.test(cfg.startMid)) return "起始 mid 应为纯数字";
        if (cfg.endMid && !/^\d+$/.test(cfg.endMid)) return "结束 mid 应为纯数字";
        if (cfg.startMid && cfg.endMid && cmpMid(cfg.startMid, cfg.endMid) > 0)
          return "起始 mid 不能大于结束 mid";
        if (!cfg.startMid && !cfg.endMid)
          return "请至少填写起始 mid 或结束 mid（双空会扫全时间线）";
      }
      if (cfg.type === "before") {
        if (!(cfg.months >= 1)) return "时间预设的月数应大于 0";
      }
      return null;
    }

    // --- actions ---
    function savePreview(stats, cfg, uid, stopped) {
      if (uid !== getLoginUid()) {
        clearPreview();
        log("预览期间登录账号已变化，请重新预览。", "warn");
        return;
      }
      const { hits } = stats;
      const incomplete = stopped || stats.incomplete;
      state.lastPreview = { uid, hits, filterCfg: cfg, at: Date.now(), incomplete };
      const { pendingLocks: lockable, pendingCancels: cancelable } = stats;
      let status = "预览完成";
      if (stopped) status = "预览已停止，已保留部分预览";
      else if (stats.incomplete) status = `${stats.incompleteReason}，已保留部分预览`;
      log(
        `${status} — 扫描 ${stats.scanned} · 待锁 ${lockable} · 待取消 ${cancelable} · 跳过 ${stats.skipped}`,
        incomplete ? "warn" : "summary"
      );
      if (lockable > 0 || cancelable > 0) {
        log(`点「执行」将锁定 ${lockable} 条、取消快转 ${cancelable} 条（跳过项不会发送请求）`, "info");
      } else {
        log("没有需要锁定或取消快转的项目。", "info");
      }
    }

    async function doPreview() {
      refreshUidHint();
      const uid = getLoginUid();
      const cfg = currentFilterCfg();
      const err = validateCfg(cfg, uid);
      if (err) {
        log(err, "error");
        return;
      }
      const runtimeCfg = readRuntimeCfg();
      clearPreview();
      setMode("previewing");
      state.abortCtrl = new AbortController();
      const { signal } = state.abortCtrl;
      // 扫描被手动中止时没有返回值，保留本轮最后一次更新面板的进度。
      let progress = null;
      const scanOptions = {
        uid,
        signal,
        onLog: log,
        onProgress(stats) {
          progress = stats;
          setCounts(stats);
        },
      };
      log("— 预览开始 —", "info");
      logRuntimeCfg(runtimeCfg);
      const releaseRumSuppression = beginRumSuppression();
      try {
        logRumSuppressionNotice(log, releaseRumSuppression);
        if ($("#wbl-delete-perm").checked)
          log("⚠ 删除兜底已开启：执行时「不支持变更可见范围」的微博将被直接删除（不可恢复）", "warn");
        let stats;
        if (cfg.type === "date" || cfg.type === "before") {
          // Time-range filters: let the server do the date filtering via
          // searchProfile instead of pulling the whole timeline.
          const timeRange = cfg.type === "date"
            ? {
                starttime: cfg.start ? dateStrToEpochSec(cfg.start, false) : undefined,
                endtime: cfg.end ? dateStrToEpochSec(cfg.end, true) : nowEpochSec(),
              }
            : { endtime: dateStrToEpochSec(cfg.cutoffDay, false), endExclusive: true };
          stats = await runApiModeSearchProfile({
            ...scanOptions,
            ...timeRange,
            cancelQuickReposts: cfg.cancelQuickReposts,
            concurrency: runtimeCfg.concurrency,
          });
        } else {
          // "recent N" / "mid 范围": no server-side equivalent, fall back to
          // full mymblog pagination + client-side filter.
          stats = await runApiMode({
            ...scanOptions,
            filterCfg: cfg,
            dryRun: true,
          });
        }
        savePreview(stats, cfg, uid, false);
      } catch (e) {
        if (e.name === "AbortError" && signal.aborted) {
          if (progress?.hits.length) savePreview(progress, cfg, uid, true);
          else log("预览已停止，尚未命中微博。", "warn");
        } else if (e.code === "AUTH") log(`鉴权错误: ${e.message}（请重新登录）`, "error");
        else log(`预览出错: ${e.message}`, "error");
      } finally {
        releaseRumSuppression();
        setMode("idle");
      }
    }

    async function doRun() {
      refreshUidHint();
      const uid = getLoginUid();
      if (state.lastPreview && state.lastPreview.uid !== uid) {
        clearPreview();
        log("登录账号已变化或无法确认，请重新预览。", "warn");
        return;
      }
      const cfg = currentFilterCfg();
      const err = validateCfg(cfg, uid);
      if (err) {
        log(err, "error");
        return;
      }
      // Reuse the mids from the last preview instead of re-scanning.
      if (!state.lastPreview) {
        log("请先点「预览」扫描命中微博，再点「执行」。", "warn");
        return;
      }
      if (!sameFilterCfg(state.lastPreview.filterCfg, cfg)) {
        log("筛选条件与上次预览不一致，请重新点「预览」后再执行。", "warn");
        return;
      }
      const hits = state.lastPreview.hits;
      const toLock = countLockable(hits);
      const toCancel = countCancelable(hits);
      const skipped = hits.length - toLock - toCancel;
      if (toLock === 0 && toCancel === 0) {
        log("没有待锁定或待取消的项目（均已完成或会自动跳过）。", "summary");
        return;
      }
      const ageMin = Math.round((Date.now() - state.lastPreview.at) / 60000);
      const deletePerm = $("#wbl-delete-perm").checked;
      const ok = confirm(
        (state.lastPreview.incomplete ? "扫描未完成，本次仅处理部分预览中已命中的微博。\n\n" : "") +
          `本次将分两步执行：\n` +
          `1. 将锁定 ${toLock} 条微博（设为「仅自己可见」，可恢复）；\n` +
          `2. 将取消快转 ${toCancel} 条（移除转发关系）；\n` +
          `3. 跳过 ${skipped} 条。\n` +
          (deletePerm ? `\n⚠ 已开启删除兜底：微博明确拒绝变更可见范围时将【直接删除，不可恢复】\n` : "") +
          (toCancel > 0 ? `\n停止操作不会回滚已经取消的快转。\n` : "") +
          (ageMin > 0 ? `预览时间为 ${ageMin} 分钟前。\n` : "") +
          "执行时直接使用预览清单。若已手动修改微博，请取消并重新预览。\n" +
          `\n确认执行？`
      );
      if (!ok) {
        log("已取消执行", "warn");
        return;
      }
      const runtimeCfg = readRuntimeCfg();
      // Real run: lock by the previewed mids directly (no re-scan).
      setMode("running");
      state.abortCtrl = new AbortController();
      logRuntimeCfg(runtimeCfg);
      const releaseRumSuppression = beginRumSuppression();
      try {
        logRumSuppressionNotice(log, releaseRumSuppression);
        await lockByIds(hits, {
          uid,
          onLog: log,
          onProgress: setCounts,
          signal: state.abortCtrl.signal,
          deletePerm,
          concurrency: runtimeCfg.concurrency,
        });
      } catch (e) {
        if (e.name === "AbortError") log("执行已停止（已完成的不会回滚）", "warn");
        else if (e.code === "AUTH") log(`鉴权错误: ${e.message}（请重新登录）`, "error");
        else log(`执行出错: ${e.message}`, "error");
      } finally {
        releaseRumSuppression();
        setMode("idle");
      }
    }

    function doStop() {
      if (state.abortCtrl) {
        state.abortCtrl.abort();
        log("收到停止指令，正在中止当前请求...", "warn");
      }
    }

    els.previewBtn.addEventListener("click", doPreview);
    els.runBtn.addEventListener("click", doRun);
    els.stopBtn.addEventListener("click", doStop);
    els.clearBtn.addEventListener("click", () => {
      els.log.innerHTML = "";
      clearPreview();
      log("已清空日志与预览缓存，请重新预览后再执行。", "info");
    });

    // minimize / drag
    let minimized = false;
    els.minimizeBtn.addEventListener("click", () => {
      minimized = !minimized;
      els.body.style.display = minimized ? "none" : "";
      els.minimizeBtn.textContent = minimized ? "＋" : "—";
    });

    let dragging = false;
    let dx = 0;
    let dy = 0;
    const header = $("#wbl-header");
    header.addEventListener("mousedown", (e) => {
      if (e.target === els.minimizeBtn) return;
      dragging = true;
      const rect = host.getBoundingClientRect();
      dx = e.clientX - rect.left;
      dy = e.clientY - rect.top;
      e.preventDefault();
    });
    window.addEventListener("mousemove", (e) => {
      if (!dragging) return;
      host.style.left = `${e.clientX - dx}px`;
      host.style.top = `${e.clientY - dy}px`;
      host.style.right = "auto";
    });
    window.addEventListener("mouseup", () => (dragging = false));

    setMode("idle");
    log("面板已加载。默认 dry-run 预览，点「执行」会二次确认。", "info");
    const bootUid = getUid();
    if (bootUid) log(`当前 UID: ${bootUid}`, "info");
    else log("提示：未识别到 UID，请确认已登录，或打开 https://weibo.com/u/<你的uid>", "warn");
  }

  // ===========================================================================
  // Stylesheet + HTML (kept inline for a single-file userscript)
  // ===========================================================================

  const STYLE = `
  <style>
    :host, * { box-sizing: border-box; font-family: -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif; }
    .wbl-panel {
      width: 380px; background: #1f2329; color: #e6e6e6;
      border: 1px solid #3a3f4b; border-radius: 10px;
      box-shadow: 0 8px 32px rgba(0,0,0,.4); font-size: 13px; line-height: 1.5;
      overflow: hidden;
    }
    .wbl-header {
      display: flex; align-items: center; justify-content: space-between;
      padding: 8px 12px; background: #2a2f38; cursor: move; user-select: none;
      border-bottom: 1px solid #3a3f4b;
    }
    .wbl-title { font-weight: 600; font-size: 13px; }
    .wbl-title small { color: #9aa0aa; font-weight: 400; margin-left: 6px; }
    .wbl-min { background: transparent; color: #9aa0aa; border: none; cursor: pointer; font-size: 16px; line-height: 1; padding: 0 4px; }
    .wbl-body { padding: 10px 12px 12px; max-height: 70vh; overflow-y: auto; }
    .wbl-section { margin-bottom: 10px; }
    .wbl-label { display: block; color: #9aa0aa; font-size: 11px; margin-bottom: 4px; text-transform: uppercase; letter-spacing: .3px; }
    .wbl-radios { display: flex; gap: 12px; flex-wrap: wrap; }
    .wbl-radios label { display: inline-flex; align-items: center; gap: 4px; cursor: pointer; }
    .wbl-option { display: flex; align-items: flex-start; gap: 6px; margin-top: 8px; cursor: pointer; }
    .wbl-option input { margin-top: 3px; }
    .wbl-option-text { display: flex; flex-direction: column; }
    .wbl-option-text small { color: #6b7280; font-size: 10px; }
    .wbl-row { display: flex; gap: 6px; align-items: center; margin-top: 4px; }
    #wbl-recent-n { width: 240px; flex: 0 1 240px; min-width: 0; }
    #wbl-recent-panel .wbl-hint { flex: 0 0 auto; white-space: nowrap; }
    .wbl-panel input[type=text], .wbl-panel input[type=date], .wbl-panel input[type=number], .wbl-panel select {
      background: #2c313a; border: 1px solid #3a3f4b; color: #e6e6e6;
      border-radius: 5px; padding: 4px 7px; font-size: 12px; width: 100%;
    }
    .wbl-panel input:disabled, .wbl-panel select:disabled { opacity: .5; }
    .wbl-btns { display: flex; gap: 6px; flex-wrap: wrap; margin: 8px 0; }
    .wbl-btn {
      flex: 1; min-width: 70px; padding: 7px 8px; border-radius: 6px; border: none;
      cursor: pointer; font-size: 12px; font-weight: 600; transition: opacity .15s;
    }
    .wbl-btn:disabled { opacity: .4; cursor: not-allowed; }
    .wbl-preview { background: #3b6ea8; color: #fff; }
    .wbl-run { background: #d97706; color: #fff; }
    .wbl-stop { background: #c0392b; color: #fff; }
    .wbl-clear { background: #4a4f5a; color: #fff; }
    .wbl-counts { display: grid; grid-template-columns: repeat(7, 1fr); gap: 4px; margin: 8px 0; }
    .wbl-count { background: #2c313a; border-radius: 5px; padding: 5px 4px; text-align: center; }
    .wbl-count b { display: block; font-size: 15px; }
    .wbl-count span { font-size: 10px; color: #9aa0aa; }
    .wbl-c-success b { color: #34d399; }
    .wbl-c-skipped b { color: #9aa0aa; }
    .wbl-c-failed b { color: #f87171; }
    .wbl-c-deleted b { color: #fbbf24; }
    .wbl-c-hits b { color: #60a5fa; }
    .wbl-c-cancel b { color: #fbbf24; }
    .wbl-log {
      background: #15181d; border: 1px solid #2c313a; border-radius: 6px;
      padding: 6px 8px; height: 180px; overflow-y: auto; font-family: Consolas, monospace;
      font-size: 11px; line-height: 1.6;
    }
    .wbl-log-line { white-space: pre-wrap; word-break: break-all; }
    .wbl-info { color: #cbd5e1; }
    .wbl-hit { color: #93c5fd; }
    .wbl-success { color: #34d399; }
    .wbl-muted { color: #6b7280; }
    .wbl-warn { color: #fbbf24; }
    .wbl-error { color: #f87171; }
    .wbl-summary { color: #c4b5fd; font-weight: 600; border-top: 1px solid #2c313a; margin-top: 4px; padding-top: 4px; }
    .wbl-uid { font-size: 11px; color: #6b7280; margin-bottom: 6px; }
    .wbl-hint { font-size: 10px; color: #6b7280; margin-top: 6px; }
  </style>`;

  function BUILD_PANEL_HTML() {
    return `
    <div class="wbl-panel">
      <div class="wbl-header" id="wbl-header">
        <span class="wbl-title">微博批量锁 <small>v0.8.9</small></span>
        <button class="wbl-min" id="wbl-min" title="收起/展开">—</button>
      </div>
      <div class="wbl-body" id="wbl-body">
        <div class="wbl-uid" id="wbl-uid"></div>

        <div class="wbl-section">
          <span class="wbl-label">筛选方式</span>
          <div class="wbl-radios">
            <label><input type="radio" name="wbl-filter" value="recent" checked> 最近N条</label>
            <label><input type="radio" name="wbl-filter" value="before"> 时间预设</label>
            <label><input type="radio" name="wbl-filter" value="date"> 日期范围</label>
            <label><input type="radio" name="wbl-filter" value="mid"> mid范围</label>
          </div>
          <div id="wbl-recent-panel" class="wbl-row">
            <input type="number" id="wbl-recent-n" value="10" min="1" placeholder="N">
            <span class="wbl-hint" style="margin:0">条（按时间倒序）</span>
          </div>
          <div id="wbl-before-panel" class="wbl-row" style="display:none">
            <select id="wbl-before-months">
              <option value="1">1 个月前</option>
              <option value="3" selected>3 个月前</option>
              <option value="6">半年前 (6个月)</option>
              <option value="12">1 年前 (12个月)</option>
            </select>
            <span class="wbl-hint" id="wbl-before-cutoff" style="margin:0"></span>
          </div>
          <div id="wbl-date-panel" class="wbl-row" style="display:none">
            <input type="date" id="wbl-date-start" placeholder="起始">
            <span>~</span>
            <input type="date" id="wbl-date-end" placeholder="结束">
          </div>
          <div id="wbl-mid-panel" class="wbl-row" style="display:none">
            <input type="text" id="wbl-mid-start" placeholder="起始 mid" inputmode="numeric">
            <span>~</span>
            <input type="text" id="wbl-mid-end" placeholder="结束 mid" inputmode="numeric">
          </div>
          <label class="wbl-option">
            <input type="checkbox" id="wbl-cancel-quick-reposts">
            <span class="wbl-option-text">
              <span>同时取消筛选范围内的快转</span>
              <small>默认关闭；取消快转会移除转发关系，执行前会再次确认。</small>
            </span>
          </label>
        </div>

        <div class="wbl-section">
          <span class="wbl-label">并发上限：
            <input type="number" id="wbl-concurrency" value="3" min="1" max="3" step="1" style="width:50px;display:inline-block;vertical-align:middle">
            个任务</span>
          <div class="wbl-hint">用于 searchProfile 页波次与锁定 worker；设为 1 可退化为串行。mymblog 翻页始终串行。</div>
        </div>

        <div class="wbl-section">
          <span class="wbl-label">请求限速（每 10 秒）</span>
          <div class="wbl-row">
            <span>搜索</span>
            <input type="number" id="wbl-rate-search" value="15" min="1" max="15" step="1" style="width:50px;display:inline-block;vertical-align:middle">
            <span>次</span>
            <span style="margin-left:8px">时间线</span>
            <input type="number" id="wbl-rate-timeline" value="8" min="1" max="15" step="1" style="width:50px;display:inline-block;vertical-align:middle">
            <span>次</span>
          </div>
          <div class="wbl-hint">搜索桶用于 searchProfile 页波次；时间线桶用于 mymblog（最近 N / mid 范围 / 补扫，深页自动加压）。写桶固定 10/10s 不暴露。搜索默认 15 仅 Python 参考版实测，Tampermonkey 待验证；mymblog 命中风控后逐次延长等待时间。</div>
        </div>

        <div class="wbl-section">
          <span class="wbl-label">删除兜底（不可逆）</span>
          <div class="wbl-row">
            <label style="display:inline-flex;align-items:center;gap:5px;cursor:pointer">
              <input type="checkbox" id="wbl-delete-perm"> 删除「不支持改可见范围」的微博
            </label>
          </div>
          <div class="wbl-hint">默认关闭。开启后执行时遇到服务端永久拒绝（暂不支持变更可见范围）的微博将调用删除接口直接删除——不可恢复，谨慎开启。</div>
        </div>

        <div class="wbl-btns">
          <button class="wbl-btn wbl-preview" id="wbl-preview">预览(dry-run)</button>
          <button class="wbl-btn wbl-run" id="wbl-run">执行</button>
          <button class="wbl-btn wbl-stop" id="wbl-stop" disabled>停止</button>
          <button class="wbl-btn wbl-clear" id="wbl-clear">清空</button>
        </div>

        <div class="wbl-counts">
          <div class="wbl-count wbl-c-success"><b id="wbl-c-success">0</b><span>成功</span></div>
          <div class="wbl-count wbl-c-deleted"><b id="wbl-c-deleted">0</b><span>已删</span></div>
          <div class="wbl-count wbl-c-skipped"><b id="wbl-c-skipped">0</b><span>跳过</span></div>
          <div class="wbl-count wbl-c-failed"><b id="wbl-c-failed">0</b><span>失败</span></div>
          <div class="wbl-count"><b id="wbl-c-scanned">0</b><span>已扫描</span></div>
          <div class="wbl-count wbl-c-hits"><b id="wbl-c-hits">0</b><span>待锁</span></div>
          <div class="wbl-count wbl-c-cancel"><b id="wbl-c-cancel">0</b><span>待取消</span></div>
        </div>

        <div class="wbl-log" id="wbl-log"></div>
        <div class="wbl-hint">默认 dry-run 不改数据；「执行」会先统计再二次确认。</div>
      </div>
    </div>`;
  }

  // ===========================================================================
  // Bootstrap
  // ===========================================================================

  function isOwnProfilePage() {
    const loginUid = getLoginUid();
    const profileUid = getProfileUid();
    return Boolean(loginUid && profileUid === loginUid);
  }

  function boot() {
    // Only show on personal profile routes; keep tracking SPA route changes.
    if (window.top !== window.self) return;
    if (!/weibo\.com/.test(window.location.hostname)) return;

    const syncPanelVisibility = () => {
      const host = document.getElementById(PANEL_ID);
      if (!isOwnProfilePage()) {
        if (host) host.style.display = "none";
        return;
      }
      if (!document.body) return;
      if (!host) {
        createPanel();
      } else {
        host.style.removeProperty("display");
        host.dispatchEvent(new Event("wbl:routechange"));
      }
    };
    onSpaNavigate(syncPanelVisibility);
    if (document.body) syncPanelVisibility();
    else document.addEventListener("DOMContentLoaded", syncPanelVisibility, { once: true });
  }

  boot();
})();
