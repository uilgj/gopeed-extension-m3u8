'use strict';

/**
 * 本地测试：用 Node 直接跑，不需要 Gopeed。
 *
 *   node test/run.js
 *
 * 1) 纯函数单元测试：URL 解析、属性解析、播放列表解析、码流选择
 * 2) 用一个假的 gopeed 运行时 + 假的 fetch 跑通完整的 onResolve 流程
 *    （native / segments / 错误分支都覆盖）
 */

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const FIXTURES = path.join(__dirname, 'fixtures');
const masterText = fs.readFileSync(path.join(FIXTURES, 'master.m3u8'), 'utf8');
const media720Text = fs.readFileSync(path.join(FIXTURES, 'media-720p.m3u8'), 'utf8');

const MASTER_URL = 'https://cdn.example.com/videos/demo/master.m3u8';
const MEDIA720_URL = 'https://cdn.example.com/videos/demo/720p/index.m3u8';
const MEDIA1080_URL = 'https://cdn2.example.com/videos/demo/1080p.m3u8';

/* ------------------------- 假的 Gopeed 运行时 ------------------------- */

const handlers = [];
const logs = [];
const requests = [];
globalThis.gopeed = {
  info: { identity: 'your-name@m3u8', name: 'm3u8', author: 'your-name', title: 'M3U8', version: '1.0.0' },
  events: {
    onResolve(fn) {
      handlers.push(fn);
    }
  },
  settings: { mode: 'native', quality: '720', outExt: 'mp4', maxSegments: 3000 },
  logger: {
    debug: (m) => logs.push(['debug', m]),
    info: (m) => logs.push(['info', m]),
    warn: (m) => logs.push(['warn', m]),
    error: (m) => logs.push(['error', m])
  },
  storage: { get: () => null, set: () => {}, remove: () => {}, clear: () => {}, keys: () => [] }
};

let fetchRoutes = {};
globalThis.fetch = async (url, options) => {
  requests.push({ url, options });
  const body = fetchRoutes[url];
  if (body === undefined) {
    return { ok: false, status: 404, url, text: async () => '' };
  }
  return { ok: true, status: 200, url, text: async () => body };
};

const hls = require('../index.js');

/* ------------------------------- 工具 ------------------------------- */

let passed = 0;
const failures = [];

function test(name, fn) {
  try {
    const result = fn();
    if (result && typeof result.then === 'function') {
      return result.then(
        () => {
          passed++;
          console.log('  ok   ' + name);
        },
        (err) => {
          failures.push({ name, err });
          console.log('  FAIL ' + name + '\n       ' + (err && err.message));
        }
      );
    }
    passed++;
    console.log('  ok   ' + name);
  } catch (err) {
    failures.push({ name, err });
    console.log('  FAIL ' + name + '\n       ' + (err && err.message));
  }
  return Promise.resolve();
}

async function resolveTask(url, settingsPatch) {
  Object.assign(globalThis.gopeed.settings, {
    mode: 'native',
    quality: '720',
    outExt: 'mp4',
    maxSegments: 3000,
    referer: '',
    cookie: '',
    userAgent: '',
    fingerprint: 'none'
  }, settingsPatch || {});
  const ctx = { req: { url, extra: { header: {} } }, res: null };
  await handlers[0](ctx);
  return ctx.res;
}

/* ------------------------------ 测试 ------------------------------ */

async function main() {
  console.log('\n[URL 解析]');

  await test('resolveUrl 相对路径', () => {
    assert.strictEqual(
      hls.resolveUrl('https://a.com/x/y/index.m3u8', 'seg0.ts'),
      'https://a.com/x/y/seg0.ts'
    );
    assert.strictEqual(
      hls.resolveUrl('https://a.com/x/y/index.m3u8', '../seg/seg0.ts'),
      'https://a.com/x/seg/seg0.ts'
    );
  });

  await test('resolveUrl 绝对路径 / 协议相对 / 绝对地址', () => {
    assert.strictEqual(hls.resolveUrl('https://a.com/x/y.m3u8', '/abs/s.ts'), 'https://a.com/abs/s.ts');
    assert.strictEqual(hls.resolveUrl('https://a.com/x/y.m3u8', '//cdn.b.com/s.ts'), 'https://cdn.b.com/s.ts');
    assert.strictEqual(hls.resolveUrl('https://a.com/x/y.m3u8', 'http://b.com/s.ts'), 'http://b.com/s.ts');
  });

  await test('resolveUrl 带 query 的基地址与相对地址', () => {
    assert.strictEqual(
      hls.resolveUrl('https://a.com/live/index.m3u8?token=abc', 'seg.ts?x=1'),
      'https://a.com/live/seg.ts?x=1'
    );
    assert.strictEqual(
      hls.resolveUrl('https://a.com/live/index.m3u8?token=abc', '?token=def'),
      'https://a.com/live/index.m3u8?token=def'
    );
  });

  await test('normalizePath 处理 . 与 ..', () => {
    assert.strictEqual(hls.normalizePath('/a/b/../c'), '/a/c');
    assert.strictEqual(hls.normalizePath('/a/./b//c'), '/a/b/c');
    assert.strictEqual(hls.normalizePath('a/../../b'), '../b');
  });

  console.log('\n[属性与播放列表解析]');

  await test('parseAttrs 处理引号内的逗号', () => {
    const attrs = hls.parseAttrs('BANDWIDTH=2500000,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2"');
    assert.strictEqual(attrs.BANDWIDTH, '2500000');
    assert.strictEqual(attrs.RESOLUTION, '1280x720');
    assert.strictEqual(attrs.CODECS, 'avc1.4d401f,mp4a.40.2');
  });

  await test('parsePlaylist 解析主列表', () => {
    const pl = hls.parsePlaylist(masterText, MASTER_URL);
    assert.strictEqual(pl.isMaster, true);
    assert.strictEqual(pl.variants.length, 3);
    assert.deepStrictEqual(pl.variants.map((v) => v.height), [360, 720, 1080]);
    assert.strictEqual(pl.variants[0].url, 'https://cdn.example.com/videos/demo/360p/index.m3u8');
    assert.strictEqual(pl.variants[2].url, MEDIA1080_URL);
    assert.strictEqual(pl.variants[1].averageBandwidth, 2200000);
  });

  await test('parsePlaylist 解析媒体列表（分片、KEY、MAP、总时长）', () => {
    const pl = hls.parsePlaylist(media720Text, MEDIA720_URL);
    assert.strictEqual(pl.isMaster, false);
    assert.strictEqual(pl.segments.length, 4);
    assert.strictEqual(pl.segments[0].url, 'https://cdn.example.com/videos/demo/seg/segment0.ts');
    assert.strictEqual(pl.segments[2].url, 'https://cdn.example.com/abs/segment2.ts');
    assert.strictEqual(pl.segments[3].url, 'https://cdn.example.com/videos/demo/seg/segment3.ts');
    assert.strictEqual(pl.initSegment, 'https://cdn.example.com/videos/demo/720p/init.mp4');
    assert.strictEqual(pl.segments[0].key.uri, 'https://cdn.example.com/videos/demo/720p/key.bin');
    assert.strictEqual(pl.hasEncryption, true);
    assert.strictEqual(Math.round(pl.totalDuration * 1000) / 1000, 31.359);
    assert.strictEqual(pl.targetDuration, 10);
  });

  console.log('\n[码流选择]');

  await test('pickVariant best / worst / 720 / 240', () => {
    const pl = hls.parsePlaylist(masterText, MASTER_URL);
    assert.strictEqual(hls.pickVariant(pl.variants, 'best').height, 1080);
    assert.strictEqual(hls.pickVariant(pl.variants, 'worst').height, 360);
    assert.strictEqual(hls.pickVariant(pl.variants, '720').height, 720);
    // 没有不超过 240p 的档位时退回最低档
    assert.strictEqual(hls.pickVariant(pl.variants, '240').height, 360);
  });

  await test('deriveName 处理 index.m3u8 这类通用名', () => {
    assert.strictEqual(hls.deriveName(MASTER_URL), 'demo');
    assert.strictEqual(hls.deriveName('https://a.com/v/2024/07/abc123/index.m3u8'), 'abc123');
    assert.strictEqual(hls.deriveName('https://a.com/index.m3u8'), 'a.com');
  });

  console.log('\n[onResolve 端到端（假 Gopeed + 假 fetch）]');

  await test('native 模式挑选 720p 并保留请求头', async () => {
    requests.length = 0;
    fetchRoutes = { [MASTER_URL]: masterText, [MEDIA720_URL]: media720Text };
    const res = await resolveTask(MASTER_URL, { quality: '720', referer: 'https://www.site.com/', cookie: 'sid=1' });
    assert.strictEqual(res.name, '');
    assert.strictEqual(res.files.length, 1);
    assert.strictEqual(res.files[0].name, 'demo.mp4');
    assert.strictEqual(res.files[0].req.url, MEDIA720_URL);
    assert.strictEqual(res.files[0].req.extra.header.Referer, 'https://www.site.com/');
    assert.strictEqual(res.files[0].req.extra.header.Cookie, 'sid=1');
    // 第一次拉主列表，第二次拉子列表，请求头都要带上
    assert.strictEqual(requests.length, 2);
    assert.strictEqual(requests[0].options.headers.Referer, 'https://www.site.com/');
    assert.strictEqual(requests[1].options.headers.Cookie, 'sid=1');
  });

  await test('native 模式最高画质的子列表拿不到时回退到该地址', async () => {
    requests.length = 0;
    fetchRoutes = { [MASTER_URL]: masterText };
    const res = await resolveTask(MASTER_URL, { quality: 'best' });
    assert.strictEqual(res.files[0].req.url, MEDIA1080_URL);
    assert.strictEqual(res.files[0].name, 'demo.mp4');
  });

  await test('segments 模式展开分片并带 -init 段', async () => {
    fetchRoutes = { [MEDIA720_URL]: media720Text };
    const res = await resolveTask(MEDIA720_URL, { mode: 'segments' });
    assert.strictEqual(res.name, 'demo');
    assert.strictEqual(res.files.length, 5);
    assert.strictEqual(res.files[0].name, '000-init.mp4');
    assert.strictEqual(res.files[1].name, '000.ts');
    assert.strictEqual(res.files[1].req.url, 'https://cdn.example.com/videos/demo/seg/segment0.ts');
    assert.strictEqual(res.files[4].name, '003.ts');
  });

  await test('segments 模式超过分片上限时报错', async () => {
    fetchRoutes = { [MEDIA720_URL]: media720Text };
    await assert.rejects(() => resolveTask(MEDIA720_URL, { mode: 'segments', maxSegments: 2 }), /超过上限/);
  });

  await test('目标不是 m3u8 时报错', async () => {
    fetchRoutes = { 'https://a.com/video.m3u8': '<html><body>403 Forbidden</body></html>' };
    await assert.rejects(() => resolveTask('https://a.com/video.m3u8'), /不是有效的 m3u8/);
  });

  await test('播放列表请求失败（非 2xx）时报错', async () => {
    fetchRoutes = {};
    await assert.rejects(() => resolveTask('https://a.com/video.m3u8'), /HTTP 404/);
  });

  await test('非 http(s) 地址报错', async () => {
    fetchRoutes = {};
    let caught = null;
    try {
      await resolveTask('ftp://a.com/video.m3u8');
    } catch (err) {
      caught = err;
    }
    assert.ok(caught && /http\(s\)/.test(caught.message), '应当抛出协议错误');
  });

  console.log('\n[收尾]');
  console.log('  通过 ' + passed + ' 项，失败 ' + failures.length + ' 项');
  if (failures.length > 0) {
    console.log('\n失败详情：');
    for (const f of failures) {
      console.log('\n* ' + f.name);
      console.log(f.err && f.err.stack ? f.err.stack : f.err);
    }
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('测试脚本异常：', err);
  process.exitCode = 1;
});
