'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { extractFromHtml, parseViewerCount, filterStreams, pickImageUrl } = require('../server');

test('parseViewerCount parses numbers and suffixes', () => {
  assert.equal(parseViewerCount('462'), 462);
  assert.equal(parseViewerCount('2.2K'), 2200);
  assert.equal(parseViewerCount('1.5M'), 1500000);
  assert.equal(parseViewerCount('1,234'), 1234);
  assert.equal(parseViewerCount(0), 0);
  assert.equal(parseViewerCount(null), null);
  assert.equal(parseViewerCount(''), null);
});

test('extractFromHtml parses real TikTok live card without confusing viewer count and title', () => {
  const sampleHtml = `
    <html><head><title>Gaming - TikTok LIVE categories</title></head><body>
      <div data-e2e="discover_category-list-live-card">
        <div class="relative">
          <div class="flex flex-nowrap absolute top-12 z-1 start-12">
            <div class="font-tiktok text-14 text-ConstTextInverse rounded-l-4">LIVE</div>
            <div class="rounded-r-4">
              <svg></svg>
              <span class="font-tiktok text-14 leading-[18px] font-medium text-ConstTextInverse">1.2K</span>
            </div>
          </div>
          <img src="https://p19-common-sign.tiktokcdn.com/cover.webp" class="object-cover" />
          <a href="/@gamer_2026/live"></a>
        </div>
        <div class="mt-8 flex w-full flex-nowrap">
          <img class="h-32 w-32 shrink-0 cursor-pointer rounded-full" src="https://p16-common-sign.tiktokcdn.com/avatar.webp" />
          <a title="Part 2 Ranked Match 2026!" href="/@gamer_2026/live">
            <div class="font-tiktok text-14">Part 2 Ranked Match 2026!</div>
            <div><span class="font-tiktok text-12">Gamer Pro</span></div>
          </a>
        </div>
      </div>
    </body></html>
  `;
  const parsed = extractFromHtml(sampleHtml, 'https://www.tiktok.com/live/category/gaming');
  assert.equal(parsed.streams.length, 1);
  const s = parsed.streams[0];
  assert.equal(s.username, 'gamer_2026');
  assert.equal(s.title, 'Part 2 Ranked Match 2026!');
  assert.equal(s.displayName, 'Gamer Pro');
  assert.equal(s.viewers, 1200);
  assert.equal(s.viewerText, '1.2K');
  assert.equal(s.thumbnail, 'https://p19-common-sign.tiktokcdn.com/cover.webp');
  assert.equal(s.avatar, 'https://p16-common-sign.tiktokcdn.com/avatar.webp');
  assert.equal(s.cardHtml, undefined);
  assert.equal(s.cardText, undefined);
});

test('extractFromHtml handles hydration JSON with 0 viewers and object cover urls', () => {
  const jsonPayload = JSON.stringify({
    room: {
      roomId: '12345',
      status: 2,
      title: 'Zero Viewers Stream',
      user_count: 0,
      cover: { url_list: ['https://example.com/cover.jpg'] },
      user: {
        uniqueId: 'host_zero',
        nickname: 'Host Zero',
        avatarLarger: { url_list: ['https://example.com/avatar.jpg'] },
      },
    },
  });
  const html = `<html><body><script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">${jsonPayload}</script></body></html>`;
  const parsed = extractFromHtml(html, 'https://www.tiktok.com/live/category/gaming');
  assert.equal(parsed.streams.length, 1);
  assert.equal(parsed.streams[0].username, 'host_zero');
  assert.equal(parsed.streams[0].viewers, 0);
  assert.equal(parsed.streams[0].thumbnail, 'https://example.com/cover.jpg');
  assert.equal(parsed.streams[0].avatar, 'https://example.com/avatar.jpg');
});

test('filterStreams filters by minViewers and keeps 0 only when minViewers is 0', () => {
  const list = [
    { username: 'a', viewers: 0 },
    { username: 'b', viewers: 500 },
    { username: 'c', viewers: null, viewerText: null },
  ];
  assert.equal(filterStreams(list, 0).length, 3);
  assert.deepEqual(filterStreams(list, 100).map(x => x.username), ['b']);
});

test('pickImageUrl handles strings, arrays, and url_list objects', () => {
  assert.equal(pickImageUrl('https://cdn.example.com/a.jpg'), 'https://cdn.example.com/a.jpg');
  assert.equal(pickImageUrl({ url_list: ['https://cdn.example.com/b.jpg'] }), 'https://cdn.example.com/b.jpg');
  assert.equal(pickImageUrl({ invalid: 123 }), '');
});

test('extractFromHtml merges extraCardHtmls collected during scrolling', () => {
  const extraCard = `
    <div data-e2e="discover_category-list-live-card">
      <div class="rounded-r-4"><span>350</span></div>
      <a title="Scrolled Card" href="/@scrolled_user/live">
        <div class="text-14">Scrolled Card</div>
        <span class="text-12">Scrolled Name</span>
      </a>
    </div>
  `;
  const finalHtml = `
    <html><body>
      <div data-e2e="discover_category-list-live-card">
        <div class="rounded-r-4"><span>120</span></div>
        <a title="Final Card" href="/@final_user/live">
          <div class="text-14">Final Card</div>
          <span class="text-12">Final Name</span>
        </a>
      </div>
    </body></html>
  `;
  const parsed = extractFromHtml(finalHtml, 'https://www.tiktok.com/live/category/gaming', [extraCard]);
  assert.deepEqual(parsed.streams.map(s => s.username), ['scrolled_user', 'final_user']);
  assert.equal(parsed.streams[0].viewers, 350);
  assert.equal(parsed.streams[1].viewers, 120);
});
