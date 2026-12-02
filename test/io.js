// 极简 PNG 编解码辅助：读 .bin(BGRA) → ImageData 风格对象；写 PNG（zlib，无第三方）
const zlib = require('zlib');
const fs = require('fs');

function crc32(buf) {
  let table = crc32.table;
  if (!table) {
    table = crc32.table = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c;
    }
  }
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = table[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const t = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])));
  return Buffer.concat([len, t, data, crc]);
}

function encodePNG(rgba, w, h) {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0;
    Buffer.from(rgba.buffer, rgba.byteOffset + y * w * 4, w * 4).copy(raw, y * (w * 4 + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

function loadBin(binPath) {
  const meta = JSON.parse(fs.readFileSync(binPath.replace(/\.bin$/, '.json'), 'utf8').replace(/^\uFEFF/, ''));
  const bgra = fs.readFileSync(binPath);
  const n = meta.width * meta.height;
  const data = new Uint8ClampedArray(n * 4);
  for (let i = 0; i < n; i++) {
    const p = i * 4;
    data[p] = bgra[p + 2];
    data[p + 1] = bgra[p + 1];
    data[p + 2] = bgra[p];
    const a = bgra[p + 3];
    data[p + 3] = a;
    if (a < 255) { // 预乘还原
      data[p] = Math.min(255, Math.round(data[p] * 255 / a));
      data[p + 1] = Math.min(255, Math.round(data[p + 1] * 255 / a));
      data[p + 2] = Math.min(255, Math.round(data[p + 2] * 255 / a));
    }
  }
  return { width: meta.width, height: meta.height, data, src: meta.src };
}

/** 把结果贴到棋盘格上，方便肉眼判断边缘与残留 */
function composeChecker(imgData, rgba, w, h, checkerSize) {
  const cs = checkerSize || 16;
  const out = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const base = ((Math.floor(x / cs) + Math.floor(y / cs)) % 2 === 0) ? 236 : 200;
      const a = rgba[i + 3] / 255;
      out[i] = Math.round(rgba[i] * a + base * (1 - a));
      out[i + 1] = Math.round(rgba[i + 1] * a + base * (1 - a));
      out[i + 2] = Math.round(rgba[i + 2] * a + base * (1 - a));
      out[i + 3] = 255;
    }
  }
  return out;
}

module.exports = { encodePNG, loadBin, composeChecker };
