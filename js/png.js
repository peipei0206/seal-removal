/*!
 * seal-ai · PNG 元数据补丁（纯函数，Node / 浏览器通用）
 *
 * canvas.toBlob 出来的 PNG 不带 pHYs，Word / WPS / AI / CDR 一律按 96dpi 解析：
 * 472px（40mm@300dpi）贴进去会变成 125mm。这里在 IHDR 后面补一个 pHYs（单位=米），
 * 再把全部分片 CRC 保持原样拼回去。
 *
 *   SealPng.setDpi(arrayBuffer, dpi) -> Uint8Array
 *   SealPng.getDpi(arrayBuffer) -> { x, y, unit } | null
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SealPng = factory();
})(typeof self !== 'undefined' ? self : this, function () {

  var TBL = (function () {
    var t = new Int32Array(256);
    for (var n = 0; n < 256; n++) {
      var c = n;
      for (var k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c;
    }
    return t;
  })();

  function crc32(buf) {
    var c = -1;
    for (var i = 0; i < buf.length; i++) c = TBL[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ -1) >>> 0;
  }

  function u32(v) { return [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255]; }

  function makePhys(dpi) {
    var ppm = Math.round(dpi * 1000 / 25.4);
    var body = new Uint8Array([0x70, 0x48, 0x59, 0x73].concat(u32(ppm), u32(ppm), [1]));
    var len = u32(9);
    var crc = crc32(body);
    var out = new Uint8Array(4 + 4 + 9 + 4);
    out.set(len, 0); out.set(body, 4); out.set(u32(crc), 17);
    return out;
  }

  function setDpi(input, dpi) {
    var buf = input instanceof Uint8Array ? input : new Uint8Array(input);
    if (buf.length < 33) return buf;
    // 已带 pHYs 就整块剔掉再补，避免重复
    var parts = [], p = 8, had = false;
    parts.push(buf.subarray(0, 8));
    while (p + 8 <= buf.length) {
      var len = (buf[p] << 24 | buf[p + 1] << 16 | buf[p + 2] << 8 | buf[p + 3]) >>> 0;
      var type = String.fromCharCode(buf[p + 4], buf[p + 5], buf[p + 6], buf[p + 7]);
      var end = p + 12 + len;
      if (type === 'pHYs') { had = true; p = end; continue; }
      parts.push(buf.subarray(p, end));
      if (!had && type === 'IHDR') parts.push(makePhys(dpi));   // 紧跟 IHDR 插入
      if (type === 'IEND') break;
      p = end;
    }
    var total = 0;
    parts.forEach(function (b) { total += b.length; });
    var out = new Uint8Array(total), off = 0;
    parts.forEach(function (b) { out.set(b, off); off += b.length; });
    return out;
  }

  function tEXtChunk(keyword, text) {
    var kw = [], tx = [], i;
    for (i = 0; i < keyword.length; i++) kw.push(keyword.charCodeAt(i) & 255);
    for (i = 0; i < text.length; i++) tx.push(text.charCodeAt(i) & 255);
    var type = [0x74, 0x45, 0x58, 0x74];   // 'tEXt'
    var data = kw.concat([0], tx);
    var body = type.concat(data);
    var out = new Uint8Array(4 + body.length + 4);
    var len = u32(data.length);
    out.set(len, 0); out.set(body, 4); out.set(u32(crc32(body)), 4 + body.length);
    return out;
  }

  /* 插入 / 覆盖若干 tEXt 文本块：关键字须 ASCII 1..79，值须 Latin-1（勿含中文自动转义），
     同关键字的旧块先剔除，避免重复。用于写入 Software / edited / 处理步骤等留痕。 */
  function setText(input, meta) {
    var buf = input instanceof Uint8Array ? input : new Uint8Array(input);
    if (buf.length < 33 || !meta) return buf;
    var keys = Object.keys(meta);
    if (!keys.length) return buf;
    var parts = [], p = 8, inserted = false;
    parts.push(buf.subarray(0, 8));
    while (p + 8 <= buf.length) {
      var len = (buf[p] << 24 | buf[p + 1] << 16 | buf[p + 2] << 8 | buf[p + 3]) >>> 0;
      var type = String.fromCharCode(buf[p + 4], buf[p + 5], buf[p + 6], buf[p + 7]);
      var end = p + 12 + len;
      var skip = false;
      if (type === 'tEXt') {
        var k = p + 8, kw = '';
        while (k < end && buf[k] !== 0) { kw += String.fromCharCode(buf[k]); k++; }
        if (meta.hasOwnProperty(kw)) skip = true;
      }
      if (!skip) parts.push(buf.subarray(p, end));
      if (!inserted && type === 'IHDR') {
        keys.forEach(function (key) { parts.push(tEXtChunk(key, String(meta[key]))); });
        inserted = true;
      }
      if (type === 'IEND') break;
      p = end;
    }
    var total = 0;
    parts.forEach(function (b) { total += b.length; });
    var out = new Uint8Array(total), off = 0;
    parts.forEach(function (b) { out.set(b, off); off += b.length; });
    return out;
  }

  function getDpi(input) {
    var buf = input instanceof Uint8Array ? input : new Uint8Array(input);
    var p = 8;
    while (p + 8 <= buf.length) {
      var len = (buf[p] << 24 | buf[p + 1] << 16 | buf[p + 2] << 8 | buf[p + 3]) >>> 0;
      var type = String.fromCharCode(buf[p + 4], buf[p + 5], buf[p + 6], buf[p + 7]);
      if (type === 'pHYs' && len === 9) {
        var x = (buf[p + 8] << 24 | buf[p + 9] << 16 | buf[p + 10] << 8 | buf[p + 11]) >>> 0;
        var y = (buf[p + 12] << 24 | buf[p + 13] << 16 | buf[p + 14] << 8 | buf[p + 15]) >>> 0;
        return { x: Math.round(x * 25.4 / 1000), y: Math.round(y * 25.4 / 1000), unit: buf[p + 16] };
      }
      if (type === 'IEND') break;
      p += 12 + len;
    }
    return null;
  }

  return { setDpi: setDpi, getDpi: getDpi, setText: setText };
});
