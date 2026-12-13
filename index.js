'use strict';

/**
 * Gopeed 扩展：M3U8 / HLS 视频下载
 *
 * 目标：在 Gopeed 里用 m3u8 地址创建任务时，也能正常下载视频。
 *
 * 工作流程：
 *   1. 用任务里的 URL 拉取播放列表（带上用户配置的 Referer / Cookie / UA）；
 *   2. 如果是主播放列表（master，多条不同码率的子列表），按「清晰度」设置挑一条；
 *   3. native 模式：把选中的 m3u8 地址作为单个文件返回，交给 Gopeed 原生 HLS 引擎
 *      下载分片并合并（需要 Gopeed 2.0.0+）；
 *      segments 模式：把全部分片展开成多个文件返回，由 Gopeed 逐个下载（兼容 1.x，
 *      但得到的是 .ts 分片，需要自己合并，可用 tools/merge-segments.ps1）。
 *
 * 运行环境：goja（不是 Node、也不是浏览器），只能用到
 * gopeed.events / gopeed.logger / gopeed.settings / gopeed.storage 与 fetch。
 * 所以这里不用 URL、Buffer、require 等非标准 API。
 */

var GENERIC_NAMES = {
  index: 1,
  playlist: 1,
  master: 1,
  prog_index: 1,
  play: 1,
  chunklist: 1,
  main: 1,
  media: 1,
  out: 1,
  output: 1,
  stream: 1
};

/* ============================== 日志 ============================== */

function gopeedRef() {
  try {
    if (typeof gopeed !== 'undefined' && gopeed) {
      return gopeed;
    }
  } catch (e) {
    /* ignore */
  }
  return null;
}

function logAt(level, message) {
  var g = gopeedRef();
  try {
    if (g && g.logger && typeof g.logger[level] === 'function') {
      g.logger[level]('[m3u8] ' + message);
    }
  } catch (e) {
    /* ignore */
  }
}

function logInfo(message) {
  logAt('info', message);
}

function logWarn(message) {
  logAt('warn', message);
}

function logDebug(message) {
  logAt('debug', message);
}

/* ============================ URL 工具 ============================ */

/**
 * 拆分 URL 为 scheme / authority / path / query（不处理 fragment）。
 */
function parseUrlParts(url) {
  var m = /^([a-zA-Z][a-zA-Z0-9+.\-]*):(?:\/\/([^\/?#]*))?([^?#]*)(\?[^#]*)?/.exec(String(url == null ? '' : url));
  if (!m) {
    return null;
  }
  return {
    scheme: m[1],
    authority: m[2] || '',
    path: m[3] || '',
    query: m[4] || ''
  };
}

function hasScheme(url) {
  return /^[a-zA-Z][a-zA-Z0-9+.\-]*:/.test(String(url == null ? '' : url));
}

/**
 * 处理 path 里的 "." 与 ".."，并折叠重复的 "/"。
 */
function normalizePath(path) {
  var absolute = path.charAt(0) === '/';
  var parts = path.split('/');
  var out = [];
  for (var i = 0; i < parts.length; i++) {
    var seg = parts[i];
    if (seg === '') {
      if (i === 0 && absolute) {
        out.push('');
      }
      continue;
    }
    if (seg === '.') {
      continue;
    }
    if (seg === '..') {
      if (out.length > 0 && out[out.length - 1] !== '' && out[out.length - 1] !== '..') {
        out.pop();
      } else if (!absolute) {
        out.push('..');
      }
      continue;
    }
    out.push(seg);
  }
  var result = out.join('/');
  if (absolute && result.charAt(0) !== '/') {
    result = '/' + result;
  }
  if (result === '' && absolute) {
    result = '/';
  }
  return result;
}

/**
 * 按 RFC 3986 的规则把相对地址解析成绝对地址（m3u8 里的分片基本都是相对路径）。
 */
function resolveUrl(base, rel) {
  var relative = String(rel == null ? '' : rel).trim();
  if (relative === '') {
    return base;
  }
  if (hasScheme(relative)) {
    return relative;
  }
  var b = parseUrlParts(base) || { scheme: 'https', authority: '', path: '/', query: '' };
  if (relative.slice(0, 2) === '//') {
    return b.scheme + ':' + relative;
  }
  var hashAt = relative.indexOf('#');
  if (hashAt >= 0) {
    relative = relative.slice(0, hashAt);
  }
  var queryAt = relative.indexOf('?');
  var relQuery = '';
  if (queryAt >= 0) {
    relQuery = relative.slice(queryAt);
    relative = relative.slice(0, queryAt);
  }
  if (relative === '') {
    return b.scheme + '://' + b.authority + b.path + (relQuery || b.query || '');
  }
  var path;
  if (relative.charAt(0) === '/') {
    path = normalizePath(relative);
  } else {
    var dir = b.path;
    var slash = dir.lastIndexOf('/');
    dir = slash >= 0 ? dir.slice(0, slash + 1) : '';
    path = normalizePath(dir + relative);
  }
  return b.scheme + '://' + b.authority + path + relQuery;
}

function originOf(url) {
  var p = parseUrlParts(url);
  return p ? p.scheme + '://' + p.authority : '';
}

function decodeSafe(text) {
  try {
    return decodeURIComponent(text);
  } catch (e) {
    return text;
  }
}

function basenameOf(url) {
  var p = parseUrlParts(url);
  var path = p ? p.path : String(url == null ? '' : url);
  var slash = path.lastIndexOf('/');
  var name = slash >= 0 ? path.slice(slash + 1) : path;
  return decodeSafe(name);
}

function stripPlaylistExt(name) {
  return name.replace(/\.(m3u8|m3u)$/i, '');
}

function sanitizeName(name, fallback) {
  var cleaned = String(name == null ? '' : name)
    .replace(/[\\/:*?"<>|\r\n\t]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .trim();
  if (cleaned.length > 120) {
    cleaned = cleaned.slice(0, 120).trim();
  }
  return cleaned || fallback;
}

/**
 * 判断一个路径片段是否属于「没什么信息量」的目录/文件名，
 * 例如 720p、hd 这类画质目录，或 index.m3u8 这类通用名。
 */
function isGenericSegment(name) {
  if (!name) {
    return true;
  }
  var lower = name.toLowerCase();
  if (GENERIC_NAMES[lower]) {
    return true;
  }
  if (/^\d{3,4}p$/.test(lower)) {
    return true;
  }
  return /^(hd|sd|fhd|uhd|qhd|hdr|high|low|mid|medium|default|temp)$/.test(lower);
}

/**
 * 从 m3u8 地址推断输出文件名。
 * index.m3u8 / playlist.m3u8 / 720p/index.m3u8 这类无信息量的名字会退回上一级目录。
 */
function deriveName(url) {
  var p = parseUrlParts(url) || { path: String(url == null ? '' : url), authority: '' };
  var segments = p.path.split('/');
  var name = '';
  for (var i = segments.length - 1; i >= 0; i--) {
    var candidate = stripPlaylistExt(decodeSafe(segments[i]));
    if (!isGenericSegment(candidate)) {
      name = candidate;
      break;
    }
  }
  return sanitizeName(name, sanitizeName(p.authority, 'video'));
}

function extensionOf(url) {
  var p = parseUrlParts(url);
  var path = p ? p.path : String(url == null ? '' : url);
  var m = /\.([a-zA-Z0-9]{2,5})$/.exec(path);
  if (!m) {
    return 'ts';
  }
  return m[1].toLowerCase();
}

/* ========================== 播放列表解析 ========================== */

/**
 * 解析 "KEY=VALUE,KEY=VALUE" 形式的属性列表。
 * 必须处理引号内的逗号，例如 CODECS="avc1.4d401e,mp4a.40.2"。
 */
function parseAttrs(text) {
  var attrs = {};
  var s = String(text == null ? '' : text);
  var i = 0;
  var n = s.length;
  while (i < n) {
    while (i < n && (s.charAt(i) === ',' || s.charAt(i) === ' ')) {
      i++;
    }
    if (i >= n) {
      break;
    }
    var keyStart = i;
    while (i < n && s.charAt(i) !== '=') {
      i++;
    }
    if (i >= n) {
      break;
    }
    var key = s.slice(keyStart, i).trim();
    i++;
    var value;
    if (s.charAt(i) === '"') {
      i++;
      var valueStart = i;
      while (i < n && s.charAt(i) !== '"') {
        i++;
      }
      value = s.slice(valueStart, i);
      i++;
    } else {
      var rawStart = i;
      while (i < n && s.charAt(i) !== ',') {
        i++;
      }
      value = s.slice(rawStart, i).trim();
    }
    if (key) {
      attrs[key] = value;
    }
  }
  return attrs;
}

function parseResolutionHeight(resolution) {
  var m = /^(\d+)\s*[xX]\s*(\d+)$/.exec(String(resolution == null ? '' : resolution).trim());
  if (!m) {
    return 0;
  }
  return parseInt(m[2], 10) || 0;
}

/**
 * 解析 m3u8 文本。
 * 返回结构里 isMaster 为 true 表示这是主播放列表（含多条码流）。
 */
function parsePlaylist(text, baseUrl) {
  var lines = String(text == null ? '' : text).split(/\r?\n/);
  var result = {
    isMaster: false,
    variants: [],
    media: [],
    segments: [],
    initSegment: '',
    hasEncryption: false,
    totalDuration: 0,
    targetDuration: 0,
    mediaSequence: 0
  };
  var pendingVariantAttrs = null;
  var pendingSegment = null;
  var pendingByteRange = '';
  var currentKey = null;

  for (var i = 0; i < lines.length; i++) {
    var line = lines[i].replace(/^\uFEFF/, '').trim();
    if (line === '') {
      continue;
    }
    if (line.charAt(0) === '#') {
      if (line.indexOf('#EXT-X-STREAM-INF:') === 0) {
        result.isMaster = true;
        pendingVariantAttrs = parseAttrs(line.slice('#EXT-X-STREAM-INF:'.length));
      } else if (line.indexOf('#EXT-X-MEDIA:') === 0) {
        result.media.push(parseAttrs(line.slice('#EXT-X-MEDIA:'.length)));
      } else if (line.indexOf('#EXTINF:') === 0) {
        var rest = line.slice('#EXTINF:'.length);
        var commaAt = rest.indexOf(',');
        var duration = parseFloat(commaAt >= 0 ? rest.slice(0, commaAt) : rest);
        pendingSegment = {
          duration: isNaN(duration) ? 0 : duration,
          title: commaAt >= 0 ? rest.slice(commaAt + 1).trim() : ''
        };
      } else if (line.indexOf('#EXT-X-BYTERANGE:') === 0) {
        pendingByteRange = line.slice('#EXT-X-BYTERANGE:'.length).trim();
      } else if (line.indexOf('#EXT-X-KEY:') === 0) {
        currentKey = parseAttrs(line.slice('#EXT-X-KEY:'.length));
        if (currentKey.URI) {
          currentKey.uri = resolveUrl(baseUrl, currentKey.URI);
        }
        if (currentKey.METHOD && currentKey.METHOD.toUpperCase() !== 'NONE') {
          result.hasEncryption = true;
        }
      } else if (line.indexOf('#EXT-X-MAP:') === 0) {
        var mapAttrs = parseAttrs(line.slice('#EXT-X-MAP:'.length));
        if (mapAttrs.URI) {
          result.initSegment = resolveUrl(baseUrl, mapAttrs.URI);
        }
      } else if (line.indexOf('#EXT-X-TARGETDURATION:') === 0) {
        result.targetDuration = parseFloat(line.slice('#EXT-X-TARGETDURATION:'.length)) || 0;
      } else if (line.indexOf('#EXT-X-MEDIA-SEQUENCE:') === 0) {
        result.mediaSequence = parseInt(line.slice('#EXT-X-MEDIA-SEQUENCE:'.length), 10) || 0;
      }
      continue;
    }
    // 非注释行 = URI 行
    if (pendingVariantAttrs) {
      result.variants.push({
        url: resolveUrl(baseUrl, line),
        bandwidth: parseInt(pendingVariantAttrs.BANDWIDTH || '0', 10) || 0,
        averageBandwidth: parseInt(pendingVariantAttrs['AVERAGE-BANDWIDTH'] || '0', 10) || 0,
        resolution: pendingVariantAttrs.RESOLUTION || '',
        height: parseResolutionHeight(pendingVariantAttrs.RESOLUTION),
        codecs: pendingVariantAttrs.CODECS || '',
        audio: pendingVariantAttrs.AUDIO || '',
        attrs: pendingVariantAttrs
      });
      pendingVariantAttrs = null;
      continue;
    }
    if (pendingSegment) {
      result.segments.push({
        url: resolveUrl(baseUrl, line),
        duration: pendingSegment.duration,
        title: pendingSegment.title,
        byteRange: pendingByteRange,
        key: currentKey
      });
      result.totalDuration += pendingSegment.duration;
      pendingSegment = null;
      pendingByteRange = '';
      continue;
    }
    logDebug('忽略无法识别的 URI 行: ' + line);
  }
  return result;
}

function variantScore(variant) {
  if (variant.averageBandwidth) {
    return variant.averageBandwidth;
  }
  if (variant.bandwidth) {
    return variant.bandwidth;
  }
  return variant.height ? variant.height * 2000 : 0;
}

/**
 * 按清晰度设置从多条码流中选一条。
 * best / worst / 数字（如 720 表示不超过 720p 的最高画质）。
 */
function pickVariant(variants, quality) {
  if (!variants || variants.length === 0) {
    return null;
  }
  var list = variants.slice().sort(function (a, b) {
    var diff = variantScore(b) - variantScore(a);
    if (diff !== 0) {
      return diff;
    }
    return (b.height || 0) - (a.height || 0);
  });
  var q = String(quality == null ? 'best' : quality).trim().toLowerCase();
  if (q === '' || q === 'best' || q === 'auto' || q === 'max') {
    return list[0];
  }
  if (q === 'worst' || q === 'min' || q === 'lowest') {
    return list[list.length - 1];
  }
  var m = /^(\d{3,4})p?$/.exec(q);
  if (m) {
    var cap = parseInt(m[1], 10);
    var i;
    for (i = 0; i < list.length; i++) {
      if (list[i].height && list[i].height <= cap) {
        return list[i];
      }
    }
    var lowest = null;
    for (i = list.length - 1; i >= 0; i--) {
      if (!lowest || (list[i].height || 0) < (lowest.height || 0)) {
        lowest = list[i];
      }
    }
    return lowest || list[list.length - 1];
  }
  return list[0];
}

/* ============================ 配置读取 ============================ */

function currentSettings() {
  var g = gopeedRef();
  if (g && g.settings && typeof g.settings === 'object') {
    return g.settings;
  }
  return {};
}

function settingString(settings, key, fallback) {
  var value = settings ? settings[key] : undefined;
  if (value === undefined || value === null || value === '') {
    return fallback;
  }
  return String(value);
}

function settingNumber(settings, key, fallback) {
  var value = settings ? settings[key] : undefined;
  var parsed = parseInt(value, 10);
  if (isNaN(parsed) || parsed <= 0) {
    return fallback;
  }
  return parsed;
}

function applyFingerprint(name) {
  if (!name || name === 'none') {
    return;
  }
  try {
    if (typeof __gopeed_setFingerprint === 'function') {
      __gopeed_setFingerprint(name);
    } else {
      logDebug('当前 Gopeed 版本不支持 TLS 指纹模拟，已忽略');
    }
  } catch (e) {
    logDebug('设置 TLS 指纹失败: ' + e);
  }
}

function buildHeaders(req, settings) {
  var headers = {};
  var extra = (req && req.extra && req.extra.header) || {};
  for (var key in extra) {
    if (Object.prototype.hasOwnProperty.call(extra, key)) {
      headers[key] = extra[key];
    }
  }
  var userAgent = settingString(settings, 'userAgent', '');
  if (userAgent) {
    headers['User-Agent'] = userAgent;
  }
  var referer = settingString(settings, 'referer', '');
  if (referer) {
    headers['Referer'] = referer;
  }
  var cookie = settingString(settings, 'cookie', '');
  if (cookie) {
    headers['Cookie'] = cookie;
  }
  return headers;
}

/* ============================= 网络请求 ============================= */

function fetchText(url, headers) {
  if (typeof fetch !== 'function') {
    throw new Error('当前运行环境不支持 fetch，无法下载 m3u8');
  }
  var options = { method: 'GET', headers: headers || {}, redirect: 'follow' };
  return fetch(url, options).then(function (resp) {
    if (!resp) {
      throw new Error('请求播放列表失败：没有拿到响应');
    }
    var status = typeof resp.status === 'number' ? resp.status : 0;
    if (resp.ok === false || (status && (status < 200 || status >= 300))) {
      throw new Error('请求播放列表失败，HTTP ' + status + '。若站点校验了来源，请在扩展设置里填写 Referer / Cookie');
    }
    return Promise.resolve(resp.text()).then(function (text) {
      var finalUrl = resp.url ? String(resp.url) : url;
      return { text: text || '', finalUrl: finalUrl };
    });
  });
}

/* =========================== 结果构造 =========================== */

function padNumber(value, width) {
  var s = String(value);
  while (s.length < width) {
    s = '0' + s;
  }
  return s;
}

function buildNativeResource(name, mediaUrl, headers, outExt) {
  var fileName = name + (outExt ? '.' + outExt : '');
  if (!/\.m3u8(?:[?#]|$)/i.test(mediaUrl)) {
    logWarn('最终码流地址没有 .m3u8 后缀，Gopeed 可能无法识别为 HLS：' + mediaUrl);
  }
  logInfo('交给 Gopeed 下载: ' + mediaUrl + ' -> ' + fileName);
  return {
    name: '',
    size: 0,
    range: true,
    files: [
      {
        name: fileName,
        size: 0,
        req: {
          url: mediaUrl,
          extra: { header: headers }
        }
      }
    ]
  };
}

function buildSegmentsResource(name, playlist, headers, maxSegments) {
  var segments = playlist.segments || [];
  if (segments.length === 0) {
    throw new Error('播放列表里没有找到任何分片（可能是直播流，或者解析失败）');
  }
  if (playlist.hasEncryption) {
    logWarn('该播放列表使用了加密（EXT-X-KEY），segments 模式下载到的分片无法直接播放，建议把模式改成 native');
  }
  if (segments.length > maxSegments) {
    throw new Error(
      '分片数量 ' + segments.length + ' 超过上限 ' + maxSegments + '，请把模式改成 native，或调大「分片数量上限」'
    );
  }
  var width = Math.max(3, String(segments.length).length);
  var files = [];
  if (playlist.initSegment) {
    files.push({
      name: padNumber(0, width) + '-init.' + extensionOf(playlist.initSegment),
      size: 0,
      req: { url: playlist.initSegment, extra: { header: headers } }
    });
  }
  for (var i = 0; i < segments.length; i++) {
    files.push({
      name: padNumber(i, width) + '.' + extensionOf(segments[i].url),
      size: 0,
      req: { url: segments[i].url, extra: { header: headers } }
    });
  }
  logInfo('segments 模式：共 ' + files.length + ' 个文件，目录名 ' + name);
  return {
    name: name,
    size: 0,
    range: true,
    files: files
  };
}

/* ============================ 主流程 ============================ */

/**
 * 主列表（master）可能还有一层嵌套，逐层向下选到真正的媒体列表。
 */
function resolveMediaUrl(playlist, startUrl, quality, headers) {
  var mediaUrl = startUrl;
  var current = playlist;
  var level = 0;

  function step() {
    if (level >= 3 || !current.isMaster) {
      return Promise.resolve(mediaUrl);
    }
    var chosen = pickVariant(current.variants, quality);
    if (!chosen) {
      return Promise.resolve(mediaUrl);
    }
    if (chosen.audio) {
      logWarn('该码流的音频是独立轨道（AUDIO=' + chosen.audio + '），保留主列表交给 Gopeed 处理');
      return Promise.resolve(mediaUrl);
    }
    level++;
    return fetchText(chosen.url, headers).then(
      function (next) {
        mediaUrl = next.finalUrl || chosen.url;
        if (next.text.indexOf('#EXTM3U') < 0) {
          return mediaUrl;
        }
        current = parsePlaylist(next.text, mediaUrl);
        return step();
      },
      function (err) {
        logWarn('读取子播放列表失败，先按当前地址继续：' + err);
        mediaUrl = chosen.url;
        return mediaUrl;
      }
    );
  }

  return step();
}

function handleResolve(ctx) {
  var req = (ctx && ctx.req) || {};
  var url = String(req.url == null ? '' : req.url);
  if (!url) {
    throw new Error('任务地址为空');
  }
  if (!/^https?:\/\//i.test(url)) {
    throw new Error('只支持 http(s) 协议的 m3u8 地址，当前地址：' + url);
  }

  var settings = currentSettings();
  var mode = settingString(settings, 'mode', 'native').toLowerCase();
  var quality = settingString(settings, 'quality', 'best');
  var outExt = settingString(settings, 'outExt', 'mp4').replace(/^\./, '');
  var maxSegments = settingNumber(settings, 'maxSegments', 3000);

  applyFingerprint(settingString(settings, 'fingerprint', 'none'));
  var headers = buildHeaders(req, settings);

  logInfo('开始解析（mode=' + mode + '，quality=' + quality + '）: ' + url);

  return fetchText(url, headers).then(function (fetched) {
    if (fetched.text.indexOf('#EXTM3U') < 0) {
      throw new Error('目标地址不是有效的 m3u8 播放列表（找不到 #EXTM3U）');
    }
    var playlist = parsePlaylist(fetched.text, fetched.finalUrl);
    var name = deriveName(fetched.finalUrl || url);

    if (mode === 'segments') {
      ctx.res = buildSegmentsResource(name, playlist, headers, maxSegments);
      return;
    }
    if (mode !== 'native') {
      logWarn('未知的下载模式 "' + mode + '"，已按 native 处理');
    }

    return resolveMediaUrl(playlist, fetched.finalUrl || url, quality, headers).then(function (mediaUrl) {
      ctx.res = buildNativeResource(name, mediaUrl, headers, outExt);
    });
  });
}

/* ============================ 注册事件 ============================ */

(function register() {
  var g = gopeedRef();
  if (g && g.events && typeof g.events.onResolve === 'function') {
    g.events.onResolve(handleResolve);
    logDebug('m3u8 扩展已注册 onResolve');
  }
})();

/* Node 环境下把纯函数暴露出来，便于跑单元测试 */
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    parseUrlParts: parseUrlParts,
    normalizePath: normalizePath,
    resolveUrl: resolveUrl,
    originOf: originOf,
    basenameOf: basenameOf,
    deriveName: deriveName,
    sanitizeName: sanitizeName,
    parseAttrs: parseAttrs,
    parsePlaylist: parsePlaylist,
    pickVariant: pickVariant,
    variantScore: variantScore,
    buildHeaders: buildHeaders,
    handleResolve: handleResolve
  };
}
