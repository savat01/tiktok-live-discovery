/* TikTok Live Discovery - Node.js only; fetches and parses page HTML. */
'use strict';
const express = require('express');
const cors = require('cors');
const axios = require('axios');
const cheerio = require('cheerio');
const path = require('path');
const fs = require('fs');

function loadEnvFile() {
  const p = path.join(__dirname, '.env');
  if (!fs.existsSync(p)) return false;
  for (const raw of fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = raw.trim(); if (!line || line.startsWith('#')) continue;
    const i = line.indexOf('='); if (i < 1) continue;
    const k = line.slice(0, i).trim(); let v = line.slice(i + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (process.env[k] === undefined) process.env[k] = v;
  }
  return true;
}
const envLoaded = loadEnvFile();
const app = express();
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const CACHE_TTL_MS = Math.max(0, Number(process.env.CACHE_TTL_MS) || 45000);
const MAX_STREAMS = Math.min(500, Math.max(20, Number(process.env.MAX_STREAMS) || 250));
const SCAN_ROUNDS = Math.min(80, Math.max(1, Number(process.env.SCAN_ROUNDS) || 40));
const SCAN_WAIT_MS = Math.min(5000, Math.max(300, Number(process.env.SCAN_WAIT_MS) || 750));
const SCROLL_STEP_PX = Math.min(900, Math.max(150, Number(process.env.SCROLL_STEP_PX) || 280));
const MAX_CONCURRENT_PAGES = Math.min(4, Math.max(1, Number(process.env.MAX_CONCURRENT_PAGES) || 2));
const MAX_CACHE_ENTRIES = 32;

const cache = new Map();
const inFlightScans = new Map();
const categories = [
  { id: 'gaming', name: '🎮 Gaming', url: 'https://www.tiktok.com/live/category/gaming' },
  { id: 'lifestyle', name: '🌟 Lifestyle', url: 'https://www.tiktok.com/live/category/lifestyle' },
  { id: 'chatting', name: '💬 Chatting', url: 'https://www.tiktok.com/live/category/lifestyle/chatting' },
  { id: 'outdoor', name: '🏕️ Outdoor', url: 'https://www.tiktok.com/live/category/lifestyle/outdoor' },
  { id: 'talent', name: '🎭 Talent', url: 'https://www.tiktok.com/live/category/lifestyle/mix_talent' },
  { id: 'fashion', name: '👗 Fashion', url: 'https://www.tiktok.com/live/category/lifestyle/fashion' },
];

function parseHeadlessFlag() {
  const pwVal = process.env.PW_HEADLESS;
  if (pwVal !== undefined && pwVal !== '') {
    return !['0', 'false', 'no'].includes(String(pwVal).trim().toLowerCase());
  }
  const legacyVal = process.env.HEADLESS;
  if (legacyVal !== undefined && legacyVal !== '') {
    return !['0', 'false', 'no'].includes(String(legacyVal).trim().toLowerCase());
  }
  return true;
}
const PW_HEADLESS = parseHeadlessFlag();

function parseViewerCount(value) {
  if (value == null) return null;
  const raw = String(value).trim();
  if (!raw) return null;
  const normalized = raw.replace(/,/g, '');
  const m = normalized.match(/(\d+(?:\.\d+)?)\s*([kmb])?/i);
  if (!m) return null;
  const num = Number(m[1]);
  if (!Number.isFinite(num)) return null;
  return Math.round(num * ({ k: 1e3, m: 1e6, b: 1e9 }[(m[2] || '').toLowerCase()] || 1));
}
function clean(s) { return String(s || '').replace(/\s+/g, ' ').trim(); }
function absolute(u) {
  if (!u || typeof u !== 'string') return '';
  try { return new URL(u, 'https://www.tiktok.com').href; } catch { return ''; }
}
function getText($, el) { return clean($(el).text()); }
function pickImageUrl(val) {
  if (!val) return '';
  if (typeof val === 'string') return absolute(val);
  if (Array.isArray(val)) {
    for (const item of val) {
      const found = pickImageUrl(item);
      if (found) return found;
    }
    return '';
  }
  if (typeof val === 'object') {
    return pickImageUrl(val.url_list || val.urlList || val.urls || val.url || val.uri);
  }
  return '';
}

// Simple concurrency limiter for Playwright page creation
let activePages = 0;
const pageWaiters = [];
async function withPageSlot(fn) {
  if (activePages >= MAX_CONCURRENT_PAGES) {
    await new Promise(resolve => pageWaiters.push(resolve));
  }
  activePages++;
  try {
    return await fn();
  } finally {
    activePages--;
    const next = pageWaiters.shift();
    if (next) next();
  }
}

async function fetchPage(url) {
  const response = await axios.get(url, {
    timeout: 30000, maxRedirects: 5, responseType: 'text',
    headers: {
      'User-Agent': process.env.USER_AGENT || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9,ar;q=0.8',
      'Cache-Control': 'no-cache',
      'Referer': 'https://www.tiktok.com/live',
    },
    validateStatus: s => s >= 200 && s < 400,
  });
  return { html: String(response.data || ''), status: response.status, finalUrl: response.request?.res?.responseUrl || url, headers: response.headers };
}

// ---- Browser rendering (Playwright) -------------------------------------
const FETCH_MODE = String(process.env.FETCH_MODE || 'browser').toLowerCase() === 'http' ? 'http' : 'browser';
const PW_PERSISTENT = ['1', 'true', 'yes'].includes(String(process.env.PW_PERSISTENT || '').trim().toLowerCase());
const CARD_SELECTOR = '[data-e2e="discover_category-list-live-card"], [data-e2e*="discover_category-list-live-card"]';
let browserPromise = null;
let persistentContextPromise = null;

function loadPlaywrightChromium() {
  let pw;
  try { pw = require('playwright'); } catch (_) { throw new Error('حزمة playwright غير مثبتة. نفذ: npm install ثم npx playwright install chromium'); }
  const execPath = pw.chromium.executablePath();
  if (!fs.existsSync(execPath)) {
    throw new Error('متصفح Chromium الخاص بـ Playwright غير مثبت. نفذ: npx playwright install chromium');
  }
  return pw;
}

async function getBrowser() {
  if (!browserPromise) {
    const pw = loadPlaywrightChromium();
    browserPromise = pw.chromium.launch({
      headless: PW_HEADLESS,
      channel: PW_HEADLESS ? 'chromium' : undefined,
      args: ['--disable-blink-features=AutomationControlled'],
    }).catch(e => { browserPromise = null; throw e; });
  }
  return browserPromise;
}

async function getPersistentContext() {
  if (!persistentContextPromise) {
    const pw = loadPlaywrightChromium();
    persistentContextPromise = pw.chromium.launchPersistentContext(path.join(__dirname, '.browser-profile'), {
      headless: PW_HEADLESS,
      channel: PW_HEADLESS ? 'chromium' : undefined,
      userAgent: process.env.USER_AGENT || undefined,
      viewport: { width: 1366, height: 900 },
      locale: 'en-US',
      args: ['--disable-blink-features=AutomationControlled'],
    }).catch(e => { persistentContextPromise = null; throw e; });
  }
  return persistentContextPromise;
}

async function withBrowserContext(fn) {
  if (PW_PERSISTENT) {
    const ctx = await getPersistentContext();
    return fn(ctx);
  }
  const browser = await getBrowser();
  const ctx = await browser.newContext({
    userAgent: process.env.USER_AGENT || undefined,
    viewport: { width: 1366, height: 900 },
    locale: 'en-US',
  });
  try {
    return await fn(ctx);
  } finally {
    await ctx.close().catch(() => {});
  }
}

async function fetchRenderedPage(url, options = {}) {
  const { onBatch, onProgress, signal } = options;
  return withPageSlot(() => withBrowserContext(async ctx => {
    const page = await ctx.newPage();
    try {
      const resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      if (signal?.aborted) return { html: '', extraCards: [], status: resp ? resp.status() : 0, finalUrl: page.url(), headers: resp ? resp.headers() : {}, aborted: true };
      try { await page.waitForSelector(CARD_SELECTOR, { timeout: 15000 }); } catch (_) { /* diagnostics will show why */ }
      if (signal?.aborted) return { html: '', extraCards: [], status: resp ? resp.status() : 0, finalUrl: page.url(), headers: resp ? resp.headers() : {}, aborted: true };

      // Start cleanly from the top of the page and scroll slowly downward
      await page.evaluate(() => {
        window.scrollTo(0, 0);
        for (const el of document.querySelectorAll('div, main, section')) {
          if (el.scrollHeight > el.clientHeight + 40) el.scrollTop = 0;
        }
      }).catch(() => {});
      await page.waitForTimeout(350);
      try { await page.mouse.move(700, 450); } catch (_) {}

      const collectedCards = new Map();
      const emittedUsernames = new Set();
      let prevHeight = 0;
      let idleAtBottom = 0;

      for (let round = 0; round < SCAN_ROUNDS; round++) {
        if (signal?.aborted) break;
        const snapshot = await page.evaluate(selector => {
          const cards = [...document.querySelectorAll(selector)];
          const cardEntries = [];
          for (const card of cards) {
            const link = card.querySelector('a[href*="/@"][href*="/live"]');
            const href = link ? link.getAttribute('href') || '' : '';
            if (href) cardEntries.push([href, card.outerHTML]);
          }
          // Walk up from the live cards grid to find the actual category scroll container (never the sidebar)
          let scroller = null;
          let node = cards[cards.length - 1]?.parentElement || null;
          while (node && node !== document.body && node !== document.documentElement) {
            const oy = getComputedStyle(node).overflowY;
            if ((oy === 'auto' || oy === 'scroll') && node.scrollHeight > node.clientHeight + 20) {
              scroller = node;
              break;
            }
            node = node.parentElement;
          }
          if (!scroller) {
            const firstCard = cards[0];
            scroller = [...document.querySelectorAll('div, main, section')]
              .filter(el => (!firstCard || el.contains(firstCard)) && el.scrollHeight > el.clientHeight + 20 && getComputedStyle(el).overflowY !== 'hidden')
              .sort((a, b) => b.scrollHeight - a.scrollHeight)[0] || document.scrollingElement || document.documentElement;
          }
          const scrollTop = Math.round(scroller.scrollTop || window.scrollY || 0);
          const clientHeight = scroller.clientHeight || window.innerHeight || 900;
          const scrollHeight = scroller.scrollHeight || document.documentElement.scrollHeight || clientHeight;
          const atBottom = scrollTop + clientHeight >= scrollHeight - 24;
          return { cardEntries, domCount: cards.length, scrollTop, clientHeight, scrollHeight, atBottom };
        }, CARD_SELECTOR).catch(() => ({ cardEntries: [], domCount: 0, scrollTop: 0, clientHeight: 900, scrollHeight: 900, atBottom: true }));

        const prevCollected = collectedCards.size;
        const freshBatch = [];
        for (const [href, cardHtml] of snapshot.cardEntries) {
          const isNewHref = !collectedCards.has(href);
          collectedCards.set(href, cardHtml);
          if (isNewHref) {
            const parsedCard = parseCardHtml(cardHtml);
            if (parsedCard && !emittedUsernames.has(parsedCard.username.toLowerCase())) {
              emittedUsernames.add(parsedCard.username.toLowerCase());
              freshBatch.push(parsedCard);
            }
          }
        }
        if (freshBatch.length > 0 && onBatch) {
          onBatch(freshBatch, { scanned: emittedUsernames.size, round });
        }
        if (onProgress) {
          onProgress({ round, scanned: emittedUsernames.size, atBottom: snapshot.atBottom });
        }

        if (collectedCards.size >= MAX_STREAMS || signal?.aborted) break;
        if (round === 0 && snapshot.domCount === 0) break;

        const grew = collectedCards.size > prevCollected || snapshot.scrollHeight > prevHeight + 20;
        prevHeight = Math.max(prevHeight, snapshot.scrollHeight);

        if (snapshot.atBottom && !grew) {
          idleAtBottom++;
          if (idleAtBottom >= 4) break;
        } else {
          idleAtBottom = 0;
        }

        const nudge = idleAtBottom === 1 || idleAtBottom === 2;
        await page.evaluate(({ selector, step, shouldNudge }) => {
          const cards = document.querySelectorAll(selector);
          let scroller = null;
          let node = cards[cards.length - 1]?.parentElement || null;
          while (node && node !== document.body && node !== document.documentElement) {
            const oy = getComputedStyle(node).overflowY;
            if ((oy === 'auto' || oy === 'scroll') && node.scrollHeight > node.clientHeight + 20) {
              scroller = node;
              break;
            }
            node = node.parentElement;
          }
          if (scroller) {
            if (shouldNudge) scroller.scrollTop = Math.max(0, scroller.scrollTop - 220);
            scroller.scrollTop += step;
          }
          window.scrollBy(0, step);
        }, { selector: CARD_SELECTOR, step: SCROLL_STEP_PX, shouldNudge: nudge }).catch(() => {});

        await page.mouse.wheel(0, SCROLL_STEP_PX).catch(() => {});
        await page.waitForTimeout(SCAN_WAIT_MS);
      }

      const html = signal?.aborted ? '' : await page.content().catch(() => '');
      return {
        html,
        extraCards: [...collectedCards.values()],
        status: resp ? resp.status() : 0,
        finalUrl: page.url(),
        headers: resp ? resp.headers() : {},
        aborted: Boolean(signal?.aborted),
      };
    } finally {
      await page.close().catch(() => {});
    }
  }));
}

function getPage(url, options) { return FETCH_MODE === 'http' ? fetchPage(url) : fetchRenderedPage(url, options); }

function parseCardNode($q, card) {
  const $card = $q(card);
  const liveLinks = $card.find('a[href*="/@"][href*="/live"]').toArray();
  const href = liveLinks.map(a => $q(a).attr('href') || '').find(Boolean) || '';
  const match = absolute(href).match(/\/@([a-zA-Z0-9._]{2,24})\/live(?:[/?#]|$)/i);
  if (!match) return null;

  const imgs = $card.find('img').toArray();
  const imgUrl = img => {
    if (!img) return '';
    const src = $q(img).attr('src') || $q(img).attr('data-src') || $q(img).attr('srcset') || '';
    return absolute(src.split(',')[0].trim().split(/\s+/)[0]);
  };
  const avatarEl = $card.find('img[class*="rounded-full"]').first()[0] || (imgs.length > 1 ? imgs[imgs.length - 1] : null);
  const coverEl = imgs.find(el => el !== avatarEl) || null;

  // Title lives inside the metadata <a> (often has `title` attribute or text-14 div),
  // NOT inside the top-left LIVE viewer badge which also uses `text-14`.
  const infoLink = $card.find('a[href*="/@"][href*="/live"]').filter((_, a) => {
    const $a = $q(a);
    return Boolean($a.attr('title')) || $a.find('[class*="text-14"], [class*="text-12"]').length > 0;
  }).first();
  const titleFromAttr = clean(infoLink.attr('title'));
  const titleFromDiv = getText($q, infoLink.find('[class*="text-14"]').first());
  const nameEl = (infoLink.length ? infoLink : $card).find('[class*="text-12"]').first();

  // Viewer badge sits in the top overlay beside the LIVE badge (svg + span inside .rounded-r-4 or ConstTextInverse).
  const viewerBadgeEl = $card
    .find('[class*="rounded-r-"] span, svg + span, [class*="ConstTextInverse"]')
    .filter((_, el) => {
      const t = getText($q, el);
      return Boolean(t) && t.toUpperCase() !== 'LIVE' && /\d/.test(t);
    })
    .first();
  const viewerRaw = getText($q, viewerBadgeEl);
  const viewerMatch = viewerRaw.match(/\b\d+(?:[,.]\d+)?\s*[KMB]?\b/i);
  const viewerText = viewerMatch ? viewerMatch[0] : null;
  const username = match[1];

  return {
    username,
    pageUrl: `https://www.tiktok.com/@${username}/live`,
    displayName: getText($q, nameEl) || (avatarEl ? clean($q(avatarEl).attr('alt')) : '') || username,
    title: (titleFromAttr || titleFromDiv).slice(0, 240),
    thumbnail: imgUrl(coverEl),
    avatar: imgUrl(avatarEl),
    viewerText,
    viewers: parseViewerCount(viewerText),
    isLive: true,
    discoverySource: 'html-card',
  };
}

function parseCardHtml(rawCardHtml) {
  if (!rawCardHtml) return null;
  const $frag = cheerio.load(rawCardHtml);
  const el = $frag(CARD_SELECTOR).first()[0] || $frag.root().children().first()[0];
  return el ? parseCardNode($frag, el) : null;
}

function extractFromHtml(html, finalUrl, extraCardHtmls = []) {
  const $ = cheerio.load(html);
  const rows = new Map();
  const domCards = $(CARD_SELECTOR).toArray();
  const extraCards = [];
  for (const rawCardHtml of extraCardHtmls) {
    if (!rawCardHtml) continue;
    const $frag = cheerio.load(rawCardHtml);
    const el = $frag(CARD_SELECTOR).first()[0] || $frag.root().children().first()[0];
    if (el) extraCards.push({ $q: $frag, el });
  }
  const add = (username, data) => {
    if (!username) return;
    const key = username.toLowerCase();
    if (!rows.has(key)) {
      rows.set(key, {
        username,
        pageUrl: `https://www.tiktok.com/@${username}/live`,
        displayName: username,
        title: '',
        thumbnail: '',
        avatar: '',
        viewers: null,
        viewerText: null,
        isLive: true,
        discoverySource: 'html-card',
      });
    }
    const old = rows.get(key);
    for (const [k, v] of Object.entries(data)) {
      if (v !== undefined && v !== null && v !== '') old[k] = v;
    }
  };

  const allCardNodes = [
    ...extraCards,
    ...domCards.map(el => ({ $q: $, el })),
  ];
  for (const { $q, el: card } of allCardNodes) {
    const parsedCard = parseCardNode($q, card);
    if (parsedCard) add(parsedCard.username, parsedCard);
  }

  // TikTok sometimes embeds category data in hydration JSON within the HTML document.
  const seenObjects = new WeakSet();
  function walk(value, depth = 0) {
    if (!value || typeof value !== 'object' || depth > 16 || seenObjects.has(value)) return;
    seenObjects.add(value);
    if (Array.isArray(value)) { for (const v of value) walk(v, depth + 1); return; }
    const user = value.user || value.author || value.owner || {};
    const username = user.uniqueId || user.unique_id || value.uniqueId || value.unique_id;
    const room = value.room || value.liveRoom || value.live_room || value;
    if (
      typeof username === 'string' &&
      /^[a-zA-Z0-9._]{2,24}$/.test(username) &&
      (value.roomId || value.room_id || value.liveRoom || value.live_room || value.status === 2 || value.liveStatus === 2 || room.status === 2)
    ) {
      const stats = value.stats || room.stats || {};
      const rawViewers = value.user_count ?? value.viewerCount ?? value.viewer_count ?? stats.user_count ?? stats.viewer_count ?? room.user_count;
      const parsedViewers = rawViewers === undefined || rawViewers === null || rawViewers === '' ? null : Number(rawViewers);
      const viewers = Number.isFinite(parsedViewers) ? parsedViewers : null;
      add(username, {
        displayName: user.nickname || value.nickname || username,
        title: clean(value.title || room.title || '').slice(0, 240),
        viewers,
        viewerText: viewers === null ? null : String(viewers),
        thumbnail: pickImageUrl(value.cover || value.coverUrl || room.cover),
        avatar: pickImageUrl(user.avatarLarger || user.avatarMedium || user.avatarThumb),
        discoverySource: 'html-embedded-json',
      });
    }
    for (const v of Object.values(value)) walk(v, depth + 1);
  }
  $('script[type="application/json"], script#__UNIVERSAL_DATA_FOR_REHYDRATION__, script#SIGI_STATE').each((_, el) => {
    const raw = $(el).contents().text(); if (!raw || raw.length > 15_000_000) return;
    try { walk(JSON.parse(raw)); } catch (_) { /* not a JSON script */ }
  });

  const profileLinks = new Set();
  $('a[href*="/@"][href*="/live"]').each((_, a) => {
    const m = absolute($(a).attr('href')).match(/\/@([a-zA-Z0-9._]{2,24})\/live(?:[/?#]|$)/i);
    if (m) profileLinks.add(m[1]);
  });
  const bodyText = clean($('body').text());
  return {
    streams: [...rows.values()],
    diagnostics: {
      pageTitle: clean($('title').text()),
      pageLanguage: $('html').attr('lang') || '',
      htmlLength: html.length,
      cardElements: Math.max(domCards.length, extraCards.length),
      profileLinks: profileLinks.size,
      parsedCards: rows.size,
      imageElements: $('img').length,
      scripts: $('script').length,
      pageText: bodyText.slice(0, 1400),
      htmlContainsCardHook: html.includes('discover_category-list-live-card'),
      noStreamsInCategory: /No LIVE streams of this category yet/i.test(bodyText),
      finalUrl,
    },
  };
}

function getCachedCategory(categoryId) {
  if (CACHE_TTL_MS <= 0) return null;
  const entry = cache.get(categoryId);
  if (!entry) return null;
  if (Date.now() - entry.at >= CACHE_TTL_MS) {
    cache.delete(categoryId);
    return null;
  }
  return entry;
}

function setCachedCategory(categoryId, data) {
  if (CACHE_TTL_MS <= 0) return;
  if (cache.size >= MAX_CACHE_ENTRIES && !cache.has(categoryId)) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
  }
  cache.set(categoryId, { at: Date.now(), data });
}

function startCategoryScan(category) {
  if (inFlightScans.has(category.id)) {
    return inFlightScans.get(category.id);
  }
  const controller = new AbortController();
  const listeners = new Set();
  const accumulated = [];
  let waitCount = 0;

  const scan = {
    categoryId: category.id,
    controller,
    accumulated,
    addListener(fn) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
        if (listeners.size === 0 && waitCount === 0) {
          controller.abort();
        }
      };
    },
    retainPromise() { waitCount++; },
    releasePromise() {
      waitCount = Math.max(0, waitCount - 1);
      if (listeners.size === 0 && waitCount === 0) {
        controller.abort();
      }
    },
  };

  scan.promise = (async () => {
    const started = Date.now();
    console.log(`[FETCH] ${category.url}`);
    const page = await getPage(category.url, {
      signal: controller.signal,
      onBatch(batch, meta) {
        accumulated.push(...batch);
        for (const fn of listeners) fn({ type: 'batch', streams: batch, scanned: meta.scanned });
      },
      onProgress(meta) {
        for (const fn of listeners) fn({ type: 'progress', ...meta });
      },
    });
    if (page.aborted) {
      throw new Error('تم إلغاء الفحص.');
    }
    const parsed = extractFromHtml(page.html, page.finalUrl, page.extraCards);
    const scanDurationMs = Date.now() - started;
    const baseData = {
      category: category.id,
      categoryName: category.name,
      scanned: parsed.streams.length,
      httpStatus: page.status,
      diagnostics: {
        ...parsed.diagnostics,
        sourceMode: FETCH_MODE === 'http' ? 'direct-http-html-only' : 'playwright-rendered-html',
        contentType: page.headers['content-type'] || '',
      },
      scanDurationMs,
      allStreams: parsed.streams,
      htmlSnippet: { htmlStart: page.html.slice(0, 12000), htmlEnd: page.html.slice(-3000) },
    };
    setCachedCategory(category.id, baseData);
    console.log(`[PARSE] cat=${category.id} status=${page.status} html=${page.html.length} cards=${parsed.diagnostics.cardElements} links=${parsed.diagnostics.profileLinks} parsed=${parsed.streams.length} ms=${scanDurationMs}`);
    return baseData;
  })().finally(() => {
    inFlightScans.delete(category.id);
  });

  inFlightScans.set(category.id, scan);
  return scan;
}

async function scanCategory(category) {
  const scan = startCategoryScan(category);
  scan.retainPromise();
  try {
    return await scan.promise;
  } finally {
    scan.releasePromise();
  }
}

function streamMatchesMinViewers(stream, minViewers) {
  if (minViewers === 0) return true;
  const count = typeof stream.viewers === 'number' ? stream.viewers : parseViewerCount(stream.viewerText);
  return count !== null && count >= minViewers;
}

function filterStreams(allStreams, minViewers) {
  return allStreams.filter(s => streamMatchesMinViewers(s, minViewers)).slice(0, MAX_STREAMS);
}

app.disable('x-powered-by');
app.use(cors({
  origin(origin, callback) {
    if (!origin || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) {
      return callback(null, true);
    }
    return callback(new Error('CORS origin not allowed'));
  },
}));
app.use(express.json({ limit: '32kb' }));
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

app.get('/health', (_req, res) => res.json({
  status: 'ok',
  mode: FETCH_MODE === 'http' ? 'node-fetch-html-only' : 'playwright-rendered-html',
  browser: FETCH_MODE === 'browser',
  playwright: FETCH_MODE === 'browser',
  headless: PW_HEADLESS,
  cacheEntries: cache.size,
  time: new Date().toISOString(),
}));

app.get('/tiktok/categories', (_req, res) => res.json({ categories, dynamic: false, source: 'static-category-list' }));

app.get('/tiktok/streams', async (req, res) => {
  const categoryId = String(req.query.category || 'gaming');
  const category = categories.find(x => x.id === categoryId);
  if (!category) return res.status(400).json({ error: 'فئة غير معروفة', available: categories.map(x => x.id) });
  const minParsed = Number.parseInt(req.query.minViewers, 10);
  const minViewers = Number.isFinite(minParsed) ? Math.max(0, Math.min(minParsed, 1e9)) : 0;
  const force = req.query.force === '1';

  try {
    let cached = false;
    let baseData = !force ? getCachedCategory(categoryId)?.data : null;
    if (baseData) {
      cached = true;
    } else {
      baseData = await scanCategory(category);
    }

    const filtered = filterStreams(baseData.allStreams, minViewers);
    const payload = {
      category: baseData.category,
      categoryName: baseData.categoryName,
      minViewers,
      count: filtered.length,
      scanned: baseData.scanned,
      httpStatus: baseData.httpStatus,
      diagnostics: baseData.diagnostics,
      scanDurationMs: baseData.scanDurationMs,
      streams: filtered,
      cached,
    };
    if (req.query.debug === '1') payload.debug = baseData.htmlSnippet;
    res.json(payload);
  } catch (e) {
    console.error('[FETCH ERROR]', e.message);
    res.status(502).json({
      error: 'تعذر جلب مصدر صفحة TikTok مباشرة.',
      details: e.message,
      hint: 'قد تكون TikTok قد رفضت الطلب أو أعادت صفحة تحقق؛ راجع /tiktok/source لفحص HTML.',
    });
  }
});

// Real-time incremental SSE endpoint: pushes each discovered stream as Chromium scrolls down.
app.get('/tiktok/streams/stream', async (req, res) => {
  const categoryId = String(req.query.category || 'gaming');
  const category = categories.find(x => x.id === categoryId);
  if (!category) return res.status(400).json({ error: 'فئة غير معروفة', available: categories.map(x => x.id) });
  const minParsed = Number.parseInt(req.query.minViewers, 10);
  const minViewers = Number.isFinite(minParsed) ? Math.max(0, Math.min(minParsed, 1e9)) : 0;
  const force = req.query.force === '1';

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  let closed = false;
  const sendEvent = (event, data) => {
    if (closed || res.writableEnded) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  const cachedEntry = !force ? getCachedCategory(categoryId)?.data : null;
  if (cachedEntry) {
    const filtered = filterStreams(cachedEntry.allStreams, minViewers);
    sendEvent('start', { category: categoryId, categoryName: category.name, cached: true });
    if (filtered.length > 0) {
      sendEvent('batch', { streams: filtered, scanned: cachedEntry.scanned });
    }
    sendEvent('done', {
      category: cachedEntry.category,
      categoryName: cachedEntry.categoryName,
      minViewers,
      count: filtered.length,
      scanned: cachedEntry.scanned,
      httpStatus: cachedEntry.httpStatus,
      diagnostics: cachedEntry.diagnostics,
      scanDurationMs: cachedEntry.scanDurationMs,
      cached: true,
    });
    return res.end();
  }

  sendEvent('start', { category: categoryId, categoryName: category.name, cached: false });
  const scan = startCategoryScan(category);
  const sentUsernames = new Set();

  if (scan.accumulated.length > 0) {
    const initialBatch = scan.accumulated
      .filter(s => {
        const key = s.username.toLowerCase();
        if (sentUsernames.has(key)) return false;
        sentUsernames.add(key);
        return streamMatchesMinViewers(s, minViewers);
      });
    if (initialBatch.length > 0) {
      sendEvent('batch', { streams: initialBatch, scanned: scan.accumulated.length });
    }
  }

  const unsubscribe = scan.addListener(msg => {
    if (msg.type === 'batch') {
      const filteredBatch = msg.streams.filter(s => {
        const key = s.username.toLowerCase();
        if (sentUsernames.has(key)) return false;
        sentUsernames.add(key);
        return streamMatchesMinViewers(s, minViewers);
      });
      if (filteredBatch.length > 0) {
        sendEvent('batch', { streams: filteredBatch, scanned: msg.scanned });
      }
    } else if (msg.type === 'progress') {
      sendEvent('progress', { round: msg.round, scanned: msg.scanned });
    }
  });

  req.on('close', () => {
    closed = true;
    unsubscribe();
  });

  try {
    const baseData = await scan.promise;
    if (closed) return;
    // Emit any remaining streams (e.g. from embedded hydration JSON at document end)
    const remaining = baseData.allStreams.filter(s => {
      const key = s.username.toLowerCase();
      if (sentUsernames.has(key)) return false;
      sentUsernames.add(key);
      return streamMatchesMinViewers(s, minViewers);
    });
    if (remaining.length > 0) {
      sendEvent('batch', { streams: remaining, scanned: baseData.scanned });
    }
    const totalFiltered = filterStreams(baseData.allStreams, minViewers);
    sendEvent('done', {
      category: baseData.category,
      categoryName: baseData.categoryName,
      minViewers,
      count: totalFiltered.length,
      scanned: baseData.scanned,
      httpStatus: baseData.httpStatus,
      diagnostics: baseData.diagnostics,
      scanDurationMs: baseData.scanDurationMs,
      cached: false,
    });
  } catch (e) {
    if (!closed) {
      sendEvent('error', { error: e.message || 'تعذر جلب مصدر صفحة TikTok مباشرة.' });
    }
  } finally {
    unsubscribe();
    if (!res.writableEnded) res.end();
  }
});

app.get('/tiktok/source', async (req, res) => {
  const categoryId = String(req.query.category || 'gaming');
  const category = categories.find(x => x.id === categoryId);
  if (!category) return res.status(400).json({ error: 'فئة غير معروفة' });
  try {
    const page = await getPage(category.url);
    const parsed = extractFromHtml(page.html, page.finalUrl, page.extraCards);
    res.json({
      status: page.status,
      url: page.finalUrl,
      contentType: page.headers['content-type'] || '',
      diagnostics: parsed.diagnostics,
      extracted: parsed.streams,
      html: page.html.slice(0, 30000),
    });
  } catch (e) { res.status(502).json({ error: e.message }); }
});

// Diagnostic: screenshot of what the browser actually sees on the category page.
app.get('/tiktok/screenshot', async (req, res) => {
  const category = categories.find(x => x.id === String(req.query.category || 'gaming'));
  if (!category) return res.status(400).json({ error: 'فئة غير معروفة' });
  if (FETCH_MODE !== 'browser') return res.status(400).json({ error: 'يتطلب FETCH_MODE=browser' });
  try {
    const png = await withPageSlot(() => withBrowserContext(async ctx => {
      const page = await ctx.newPage();
      try {
        await page.goto(category.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
        try { await page.waitForSelector(CARD_SELECTOR, { timeout: 15000 }); } catch (_) {}
        await page.waitForTimeout(1500);
        return await page.screenshot({ fullPage: false });
      } finally {
        await page.close().catch(() => {});
      }
    }));
    res.type('png').send(png);
  } catch (e) { res.status(502).json({ error: e.message }); }
});

async function fetchRoomJson(username) {
  const url = `https://www.tiktok.com/api-live/user/room/?aid=1988&sourceType=54&uniqueId=${encodeURIComponent(username)}`;
  const headers = {
    'User-Agent': process.env.USER_AGENT || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
    Referer: `https://www.tiktok.com/@${username}/live`,
    Accept: 'application/json, text/plain, */*',
  };
  try {
    const response = await axios.get(url, { timeout: 15000, headers, validateStatus: s => s >= 200 && s < 300 });
    if (response.data?.data?.liveRoom) return response.data;
  } catch (_) { /* fall back to browser context if available */ }

  if (FETCH_MODE === 'browser') {
    return withBrowserContext(async ctx => {
      const apiResp = await ctx.request.get(url, { headers, timeout: 15000 });
      return apiResp.ok() ? await apiResp.json() : null;
    });
  }
  return null;
}

// Resolve a selected account's live playback details.
app.get('/tiktok/live', async (req, res) => {
  const username = String(req.query.username || '').trim().replace(/^@/, '');
  if (!/^[a-zA-Z0-9._]{2,24}$/.test(username)) return res.status(400).json({ error: 'اسم المستخدم غير صالح.' });
  try {
    const body = await fetchRoomJson(username);
    const data = body?.data;
    const room = data?.liveRoom;
    const user = data?.user;
    if (!room) return res.status(404).json({ error: 'لم يتم العثور على بيانات البث لهذا الحساب.' });
    let streamData;
    try { const raw = room.streamData?.pull_data?.stream_data; streamData = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch (_) {}
    let hlsUrl = null, flvUrl = null;
    for (const q of ['origin', 'uhd', 'hd', 'sd', 'ld']) {
      const main = streamData?.data?.[q]?.main;
      if (main) { hlsUrl ||= main.hls; flvUrl ||= main.flv; }
    }
    hlsUrl ||= room.stream_url?.hls_pull_url || null;
    if (!hlsUrl && !flvUrl) return res.status(404).json({ error: 'لم يتم العثور على رابط تشغيل لهذا البث.' });
    res.json({
      success: true,
      username,
      hlsUrl,
      flvUrl,
      title: room.title || '',
      viewers: Number(room.user_count) || 0,
      avatar: user?.avatarLarger || user?.avatarMedium || '',
    });
  } catch (e) { res.status(502).json({ error: 'تعذر استخراج بيانات البث حاليا.', details: e.message }); }
});

app.use((_req, res) => res.status(404).json({ error: 'المسار غير موجود.' }));

let server = null;
if (require.main === module) {
  server = app.listen(PORT, HOST, () => {
    console.log('==============================================');
    console.log(' TikTok Live Discovery');
    console.log(` http://${HOST}:${PORT}`);
    console.log(` Health: http://${HOST}:${PORT}/health`);
    console.log(` .env: ${envLoaded ? 'تم تحميله' : 'غير موجود (الإعدادات الافتراضية)'}`);
    console.log(` Mode: ${FETCH_MODE === 'browser' ? `Playwright (Chromium, ${PW_HEADLESS ? 'headless' : 'visible'})` : 'plain HTTP HTML'}`);
    console.log('==============================================');
  });

  async function shutdown() {
    if (server) server.close();
    try { if (persistentContextPromise) await (await persistentContextPromise).close(); } catch (_) {}
    try { if (browserPromise) await (await browserPromise).close(); } catch (_) {}
    process.exit(0);
  }
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = { app, extractFromHtml, parseViewerCount, filterStreams, pickImageUrl };
