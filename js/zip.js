/**
 * zip.js —— 最小 ZIP 打包（store 方式，不压缩）
 * PNG 本身已经是压缩格式，再压收益很小，这样实现最稳、无依赖。
 */
(function () {
  'use strict';

  var table = null;
  function crc32(bytes) {
    if (!table) {
      table = new Int32Array(256);
      for (var n = 0; n < 256; n++) {
        var c = n;
        for (var k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        table[n] = c;
      }
    }
    var crc = -1;
    for (var i = 0; i < bytes.length; i++) crc = table[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    return (crc ^ -1) >>> 0;
  }

  function dosTime(d) {
    var time = (d.getHours() << 11) | (d.getMinutes() << 5) | (Math.floor(d.getSeconds() / 2));
    var date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
    return { time: time, date: date };
  }

  function u16(v) { return [v & 255, (v >>> 8) & 255]; }
  function u32(v) { return [v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255]; }

  /**
   * files: [{ name: 'a.png', data: Uint8Array }]
   * 返回 Blob（application/zip）
   */
  function build(files) {
    var now = new Date();
    var dt = dosTime(now);
    var parts = [];
    var central = [];
    var offset = 0;
    var enc = new TextEncoder();

    files.forEach(function (f) {
      var nameBytes = enc.encode(f.name);
      var crc = crc32(f.data);
      var local = [];
      local.push.apply(local, u32(0x04034b50));
      local.push.apply(local, u16(20));       // 解压所需版本 2.0
      local.push.apply(local, u16(0x0800));   // 通用标志：UTF-8 文件名
      local.push.apply(local, u16(0));        // 压缩方法：0=store
      local.push.apply(local, u16(dt.time));
      local.push.apply(local, u16(dt.date));
      local.push.apply(local, u32(crc));
      local.push.apply(local, u32(f.data.length));
      local.push.apply(local, u32(f.data.length));
      local.push.apply(local, u16(nameBytes.length));
      local.push.apply(local, u16(0));
      var head = new Uint8Array(local);
      parts.push(head, new Uint8Array(nameBytes), f.data);

      var c = [];
      c.push.apply(c, u32(0x02014b50));
      c.push.apply(c, u16(0x031e));           // 版本(制作)
      c.push.apply(c, u16(20));               // 解压所需版本 2.0
      c.push.apply(c, u16(0x0800));           // 通用标志：UTF-8 文件名
      c.push.apply(c, u16(0));                // 压缩方法：0=store
      c.push.apply(c, u16(dt.time));
      c.push.apply(c, u16(dt.date));
      c.push.apply(c, u32(crc));
      c.push.apply(c, u32(f.data.length));
      c.push.apply(c, u32(f.data.length));
      c.push.apply(c, u16(nameBytes.length));
      c.push.apply(c, u16(0));                // extra
      c.push.apply(c, u16(0));                // comment
      c.push.apply(c, u16(0));                // disk start
      c.push.apply(c, u16(0));                // internal attr
      c.push.apply(c, u32(0));                // external attr
      c.push.apply(c, u32(offset));           // 本地头偏移
      central.push(new Uint8Array(c), new Uint8Array(nameBytes));

      offset += head.length + nameBytes.length + f.data.length;
    });

    var centralSize = 0;
    central.forEach(function (b) { centralSize += b.length; });
    var end = [];
    end.push.apply(end, u32(0x06054b50));
    end.push.apply(end, u16(0));
    end.push.apply(end, u16(0));
    end.push.apply(end, u16(files.length));
    end.push.apply(end, u16(files.length));
    end.push.apply(end, u32(centralSize));
    end.push.apply(end, u32(offset));
    end.push.apply(end, u16(0));

    var blobParts = parts.concat(central, [new Uint8Array(end)]);
    return new Blob(blobParts, { type: 'application/zip' });
  }

  window.SimpleZip = { build: build };
})();
