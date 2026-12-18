'use strict';

const API_BASE = window.TIKTOK_API_BASE || window.location.origin || 'http://127.0.0.1:3000';

const $ = id => document.getElementById(id);
const categoriesBar = $('categoriesBar');
const minViewersSelect = $('minViewersSelect');
const loadStreamsBtn = $('loadStreamsBtn');
const streamsLoader = $('streamsLoader');
const streamsError = $('streamsError');
const streamsGrid = $('streamsGrid');
const streamsEmpty = $('streamsEmpty');
const manualUsername = $('manualUsername');
const manualLoadBtn = $('manualLoadBtn');
const statusDiv = $('status');
const playerContainer = $('playerContainer');
const playerInfo = $('playerInfo');
const video = $('video');
const reloadStreamBtn = $('reloadStreamBtn');
const openTikTokBtn = $('openTikTokBtn');
const resultSummary = $('resultSummary');
const stopStreamBtn = $('stopStreamBtn');

let currentCategory = 'gaming';
let currentUsername = '';
let hlsInstance = null;
let activeEventSource = null;
let discoveryRequestId = 0;
let activeLiveController = null;
let liveRequestId = 0;
let categoryAllStreams = [];
let renderedUsernames = new Set();
let scanInProgress = false;

function setStatus(message, type = 'loading') {
  statusDiv.className = `status ${type}`;
  statusDiv.textContent = message;
}
function clearStatus() {
  statusDiv.className = 'status';
  statusDiv.textContent = '';
}
function formatViewers(number) {
  if (!Number.isFinite(Number(number))) return 'غير متاح';
  const n = Number(number);
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}K`;
  return String(n);
}
function stopPlayer() {
  if (hlsInstance) {
    hlsInstance.destroy();
    hlsInstance = null;
  }
  video.pause();
  video.removeAttribute('src');
  video.load();
  playerContainer.classList.add('hidden');
}
function setDiscoveryBusy(busy) {
  scanInProgress = busy;
  loadStreamsBtn.disabled = busy;
  loadStreamsBtn.textContent = busy ? '⏳ جار المسح' : '🔄 تحديث';
}
function setCategory(category) {
  currentCategory = category;
  document.querySelectorAll('.btn-category').forEach(button => {
    const active = button.dataset.category === category;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
  });
}

function getMinViewers() {
  return Number.parseInt(minViewersSelect.value, 10) || 0;
}

function matchesMinViewers(stream, minViewers) {
  if (minViewers === 0) return true;
  const n = Number(stream.viewers);
  return Number.isFinite(n) && n >= minViewers;
}

async function loadCategories() {
  try {
    const response = await fetch(`${API_BASE}/tiktok/categories`, { signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const payload = await response.json();
    if (!Array.isArray(payload.categories) || !payload.categories.length) return;
    categoriesBar.replaceChildren();
    payload.categories.forEach(category => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'btn-category';
      button.dataset.category = category.id;
      button.textContent = category.name;
      button.setAttribute('aria-pressed', 'false');
      categoriesBar.appendChild(button);
    });
    if (!payload.categories.some(item => item.id === currentCategory)) currentCategory = payload.categories[0].id;
    setCategory(currentCategory);
  } catch (error) {
    console.warn('تعذر تحميل الفئات من الخادم، سيتم استخدام الفئات الموجودة في الصفحة.', error);
  }
}

function closeActiveStreamSource() {
  if (activeEventSource) {
    activeEventSource.close();
    activeEventSource = null;
  }
}

function applyMinViewersFilter() {
  const minViewers = getMinViewers();
  const filtered = categoryAllStreams.filter(s => matchesMinViewers(s, minViewers));
  streamsGrid.replaceChildren();
  renderedUsernames.clear();
  appendStreams(filtered);
  if (filtered.length > 0) {
    streamsGrid.classList.remove('hidden');
    streamsEmpty.classList.add('hidden');
  } else if (!scanInProgress) {
    streamsGrid.classList.add('hidden');
    streamsEmpty.classList.remove('hidden');
  }
  if (!scanInProgress) {
    resultSummary.textContent = `تم عرض ${filtered.length} بث من أصل ${categoryAllStreams.length} نتيجة مكتشفة`;
  }
}

function loadStreams(force = false) {
  const requestId = ++discoveryRequestId;
  closeActiveStreamSource();

  categoryAllStreams = [];
  renderedUsernames.clear();
  streamsGrid.replaceChildren();
  streamsGrid.classList.add('hidden');
  streamsEmpty.classList.add('hidden');
  streamsError.classList.add('hidden');
  streamsLoader.textContent = '';
  const spinner = document.createElement('span');
  spinner.className = 'spinner';
  streamsLoader.append(spinner, ' جار التصفح التدريجي واستخراج البثوث...');
  streamsLoader.classList.remove('hidden');
  resultSummary.textContent = 'جار تشغيل الكروميوم في الخلفية والبدء من أعلى الصفحة...';
  setDiscoveryBusy(true);

  const query = new URLSearchParams({
    category: currentCategory,
    minViewers: '0',
    ...(force ? { force: '1' } : {}),
  });

  if (typeof EventSource === 'undefined') {
    loadStreamsFallback(requestId, query);
    return;
  }

  const es = new EventSource(`${API_BASE}/tiktok/streams/stream?${query}`);
  activeEventSource = es;
  let receivedDone = false;

  es.addEventListener('batch', event => {
    if (requestId !== discoveryRequestId) return;
    const data = JSON.parse(event.data || '{}');
    const batch = Array.isArray(data.streams) ? data.streams : [];
    const minViewers = getMinViewers();
    const newlyVisible = [];
    for (const s of batch) {
      const key = String(s.username || '').toLowerCase();
      if (!key) continue;
      if (!categoryAllStreams.some(item => item.username.toLowerCase() === key)) {
        categoryAllStreams.push(s);
      }
      if (!renderedUsernames.has(key) && matchesMinViewers(s, minViewers)) {
        newlyVisible.push(s);
      }
    }
    if (newlyVisible.length > 0) {
      appendStreams(newlyVisible);
      streamsGrid.classList.remove('hidden');
      streamsEmpty.classList.add('hidden');
    }
    resultSummary.textContent = `⏳ جار التصفح ببطء... تم استخراج ${categoryAllStreams.length} بث (المعروض: ${renderedUsernames.size})`;
  });

  es.addEventListener('progress', event => {
    if (requestId !== discoveryRequestId) return;
    const data = JSON.parse(event.data || '{}');
    resultSummary.textContent = `⏳ جار التصفح البطيء (خطوة ${(data.round || 0) + 1})... تم استخراج ${categoryAllStreams.length} بث (المعروض: ${renderedUsernames.size})`;
  });

  es.addEventListener('done', event => {
    if (requestId !== discoveryRequestId) return;
    receivedDone = true;
    closeActiveStreamSource();
    streamsLoader.classList.add('hidden');
    setDiscoveryBusy(false);

    const payload = JSON.parse(event.data || '{}');
    const diag = payload.diagnostics || {};
    const shownCount = renderedUsernames.size;

    if (shownCount === 0) {
      streamsGrid.classList.add('hidden');
      if (diag.noStreamsInCategory) {
        streamsEmpty.textContent = 'لا تعرض TikTok بثوثا مباشرة في هذه الفئة حاليا. جرّب فئة أخرى مثل Gaming أو Lifestyle.';
      } else {
        streamsEmpty.textContent = 'لم يتم العثور على بثوث مطابقة. جرّب فئة أخرى أو خفّض الحد الأدنى للمشاهدين.';
      }
      streamsEmpty.classList.remove('hidden');
    } else {
      streamsGrid.classList.remove('hidden');
      streamsEmpty.classList.add('hidden');
    }

    let summary = `تم العثور على ${shownCount} بث من أصل ${payload.scanned || categoryAllStreams.length} نتيجة مكتشفة`;
    if (payload.cached) summary += ' • من الذاكرة المؤقتة';
    if (payload.scanDurationMs) summary += ` • ${(payload.scanDurationMs / 1000).toFixed(1)} ثانية`;
    if (diag.finalUrl && /tiktok\.com\/live(?:\?|$)/i.test(diag.finalUrl)) {
      summary += ' • تنبيه: TikTok حوّل صفحة الفئة إلى صفحة LIVE العامة.';
    }
    if ((payload.scanned || 0) === 0) {
      summary += ` • الصفحة: ${diag.pageTitle || 'غير معروف'}` +
        ` | HTTP: ${payload.httpStatus}` +
        ` | حجم HTML: ${diag.htmlLength ?? 0}` +
        ` | بطاقات: ${diag.cardElements ?? 0}` +
        ` | روابط البث: ${diag.profileLinks ?? 0}`;
    }
    resultSummary.textContent = summary;
  });

  es.addEventListener('error', event => {
    if (requestId !== discoveryRequestId || receivedDone) return;
    let message = 'تعذر الاتصال بالخادم أثناء الفحص التدريجي.';
    if (event.data) {
      try {
        const parsed = JSON.parse(event.data);
        if (parsed.error) message = parsed.error;
      } catch (_) {}
    }
    closeActiveStreamSource();
    streamsLoader.classList.add('hidden');
    setDiscoveryBusy(false);
    if (renderedUsernames.size === 0) {
      streamsError.textContent = `تعذر جلب البثوث: ${message}`;
      streamsError.classList.remove('hidden');
    } else {
      resultSummary.textContent = `توقف الفحص عند ${renderedUsernames.size} بث: ${message}`;
    }
  });
}

async function loadStreamsFallback(requestId, query) {
  try {
    const response = await fetch(`${API_BASE}/tiktok/streams?${query}`);
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error || `HTTP ${response.status}`);
    if (requestId !== discoveryRequestId) return;
    categoryAllStreams = Array.isArray(payload.streams) ? payload.streams : [];
    applyMinViewersFilter();
    resultSummary.textContent = `تم العثور على ${renderedUsernames.size} بث من أصل ${payload.scanned || 0} نتيجة مكتشفة`;
  } catch (error) {
    if (requestId === discoveryRequestId) {
      streamsError.textContent = `تعذر جلب البثوث: ${error.message}`;
      streamsError.classList.remove('hidden');
    }
  } finally {
    if (requestId === discoveryRequestId) {
      streamsLoader.classList.add('hidden');
      setDiscoveryBusy(false);
    }
  }
}

function createStreamCard(stream) {
  const card = document.createElement('button');
  card.type = 'button';
  card.className = 'stream-card';
  card.dataset.username = stream.username;
  card.dataset.liveUrl = stream.pageUrl || `https://www.tiktok.com/@${encodeURIComponent(stream.username)}/live`;
  card.title = `تشغيل بث @${stream.username}`;
  card.setAttribute('aria-label', `تشغيل بث ${stream.displayName || stream.username}`);

  const thumbWrap = document.createElement('span');
  thumbWrap.className = 'thumb-wrap';
  if (stream.thumbnail) {
    const image = document.createElement('img');
    image.className = 'stream-thumb';
    image.src = stream.thumbnail;
    image.alt = stream.displayName || stream.username;
    image.loading = 'lazy';
    image.referrerPolicy = 'no-referrer';
    image.onerror = () => {
      const fallback = document.createElement('span');
      fallback.className = 'stream-thumb placeholder';
      fallback.textContent = '📺';
      image.replaceWith(fallback);
    };
    thumbWrap.appendChild(image);
  } else {
    const fallback = document.createElement('span');
    fallback.className = 'stream-thumb placeholder';
    fallback.textContent = '📺';
    thumbWrap.appendChild(fallback);
  }

  const live = document.createElement('span');
  live.className = 'stream-live';
  live.textContent = 'LIVE';
  thumbWrap.appendChild(live);

  const info = document.createElement('span');
  info.className = 'stream-info';
  const name = document.createElement('span');
  name.className = 'stream-name';
  name.textContent = stream.displayName || stream.username;
  const title = document.createElement('span');
  title.className = 'stream-title';
  title.textContent = stream.title || '';
  const username = document.createElement('span');
  username.className = 'stream-username';
  username.textContent = `@${stream.username}`;
  const viewers = document.createElement('span');
  viewers.className = 'stream-viewers';
  viewers.textContent = stream.viewers == null ? '👁️ العدد غير متاح' : `👁️ ${formatViewers(stream.viewers)}`;
  if (stream.avatar) {
    const avatar = document.createElement('img');
    avatar.className = 'stream-avatar';
    avatar.src = stream.avatar;
    avatar.alt = '';
    avatar.loading = 'lazy';
    avatar.referrerPolicy = 'no-referrer';
    info.append(avatar);
  }
  info.append(name);
  if (stream.title) info.append(title);
  info.append(username, viewers);
  card.append(thumbWrap, info);
  card.addEventListener('click', () => {
    document.querySelectorAll('.stream-card.selected').forEach(item => item.classList.remove('selected'));
    card.classList.add('selected');
    loadStreamByUsername(stream.username);
  });
  return card;
}

function appendStreams(streams) {
  const fragment = document.createDocumentFragment();
  for (const stream of streams) {
    const key = String(stream.username || '').toLowerCase();
    if (!key || renderedUsernames.has(key)) continue;
    renderedUsernames.add(key);
    fragment.appendChild(createStreamCard(stream));
  }
  streamsGrid.appendChild(fragment);
}

async function loadStreamByUsername(username) {
  const clean = String(username || '').trim().replace(/^@/, '');
  if (!/^[a-zA-Z0-9._]{2,24}$/.test(clean)) {
    setStatus('أدخل اسم مستخدم صحيحا.', 'error');
    return;
  }

  const reqId = ++liveRequestId;
  if (activeLiveController) activeLiveController.abort();
  const controller = new AbortController();
  activeLiveController = controller;
  const timeoutId = setTimeout(() => controller.abort(), 25000);

  currentUsername = clean;
  stopPlayer();
  setStatus(`جار استخراج بث @${clean}...`, 'loading');

  try {
    const response = await fetch(`${API_BASE}/tiktok/live?username=${encodeURIComponent(clean)}`, {
      signal: controller.signal,
    });
    const payload = await response.json().catch(() => ({}));
    if (reqId !== liveRequestId) return;
    if (!response.ok) throw new Error(payload.error || `HTTP ${response.status}`);
    if (!payload.hlsUrl) throw new Error('لم يرجع الخادم رابط HLS صالحا.');
    playerContainer.classList.remove('hidden');
    playerInfo.textContent = `${payload.title || 'بث مباشر'} • 👁️ ${formatViewers(payload.viewers || 0)}`;
    playHls(payload.hlsUrl);
    setStatus(`تم استخراج رابط البث @${clean}.`, 'success');
  } catch (error) {
    if (error.name !== 'AbortError' && reqId === liveRequestId) {
      setStatus(`فشل استخراج البث: ${error.message}`, 'error');
    }
  } finally {
    clearTimeout(timeoutId);
  }
}

function playHls(url) {
  if (hlsInstance) {
    hlsInstance.destroy();
    hlsInstance = null;
  }
  if (typeof Hls !== 'undefined' && Hls.isSupported()) {
    let networkRetries = 0;
    hlsInstance = new Hls({
      maxBufferLength: 30,
      maxMaxBufferLength: 60,
      enableWorker: true,
      lowLatencyMode: true,
      manifestLoadingTimeOut: 15000,
      fragLoadingTimeOut: 20000,
    });
    hlsInstance.loadSource(url);
    hlsInstance.attachMedia(video);
    hlsInstance.on(Hls.Events.MANIFEST_PARSED, () => {
      networkRetries = 0;
      video.play().catch(() => setStatus('اضغط تشغيل لبدء البث؛ قد يمنع المتصفح التشغيل التلقائي.', 'info'));
    });
    hlsInstance.on(Hls.Events.ERROR, (_event, data) => {
      if (!data.fatal) return;
      if (data.type === Hls.ErrorTypes.NETWORK_ERROR && networkRetries < 3) {
        networkRetries++;
        setStatus(`انقطع الاتصال؛ محاولة الاستعادة ${networkRetries}/3...`, 'info');
        setTimeout(() => {
          if (hlsInstance) hlsInstance.startLoad();
        }, networkRetries * 1200);
      } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
        hlsInstance.recoverMediaError();
      } else {
        setStatus('تعذر تشغيل البث. قد يكون الرابط منتهيا أو أن البث توقف.', 'error');
        hlsInstance.destroy();
        hlsInstance = null;
      }
    });
  } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
    video.src = url;
    video.play().catch(() => setStatus('اضغط تشغيل لبدء البث.', 'info'));
  } else {
    setStatus('المتصفح لا يدعم تشغيل HLS.', 'error');
  }
}

categoriesBar.addEventListener('click', event => {
  const button = event.target.closest('.btn-category');
  if (!button) return;
  setCategory(button.dataset.category);
  loadStreams();
});
loadStreamsBtn.addEventListener('click', () => loadStreams(true));
minViewersSelect.addEventListener('change', () => applyMinViewersFilter());
manualLoadBtn.addEventListener('click', () => loadStreamByUsername(manualUsername.value));
manualUsername.addEventListener('keydown', event => {
  if (event.key === 'Enter') loadStreamByUsername(manualUsername.value);
});
reloadStreamBtn.addEventListener('click', () => {
  if (currentUsername) loadStreamByUsername(currentUsername);
});
openTikTokBtn.addEventListener('click', () => {
  if (currentUsername) window.open(`https://www.tiktok.com/@${encodeURIComponent(currentUsername)}/live`, '_blank', 'noopener,noreferrer');
});
stopStreamBtn.addEventListener('click', () => {
  stopPlayer();
  clearStatus();
});

window.addEventListener('beforeunload', () => {
  closeActiveStreamSource();
  if (activeLiveController) activeLiveController.abort();
  if (hlsInstance) hlsInstance.destroy();
});
window.addEventListener('DOMContentLoaded', async () => {
  await loadCategories();
  loadStreams();
});
