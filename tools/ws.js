/* tools/ws.js —— 极简 WebSocket 客户端（零依赖，RFC6455）
 * 目的：Node 18/20 没有全局 WebSocket（Node 22 才有），用它顶替。
 * 接口刻意模仿浏览器 WebSocket 的最小子集：new / send / close / onopen / onmessage / onerror
 * onmessage 回调参数为 { data }，文本帧 data 为 string。
 */
const net = require('net');
const crypto = require('crypto');

class MiniWebSocket {
  constructor(url) {
    this.onopen = null;
    this.onmessage = null;
    this.onerror = null;
    this.onclose = null;
    this._buf = Buffer.alloc(0);
    this._frag = [];
    this._fragOp = 0;
    this._open = false;
    this._closed = false;

    const u = new URL(url);
    const port = Number(u.port || (u.protocol === 'wss:' ? 443 : 80));
    const path = (u.pathname || '/') + (u.search || '');
    const key = crypto.randomBytes(16).toString('base64');
    const req =
      'GET ' + path + ' HTTP/1.1\r\n' +
      'Host: ' + u.hostname + ':' + port + '\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      'Sec-WebSocket-Key: ' + key + '\r\n' +
      'Sec-WebSocket-Version: 13\r\n\r\n';

    this._sock = net.connect(port, u.hostname, () => this._sock.write(req));
    this._sock.on('data', (d) => this._onData(d));
    this._sock.on('error', (e) => this._fail(e));
    this._sock.on('close', () => { if (!this._closed) { this._closed = true; if (this.onclose) this.onclose({}); } });
  }

  _fail(e) { if (!this._closed && this.onerror) this.onerror(e); }

  _onData(d) {
    this._buf = Buffer.concat([this._buf, d]);
    if (!this._open) {
      const idx = this._buf.indexOf('\r\n\r\n');
      if (idx < 0) return;
      const head = this._buf.slice(0, idx).toString('latin1');
      const status = head.split('\r\n')[0];
      if (!/ 101 /.test(status)) { this._fail(new Error('WebSocket 握手失败: ' + status)); return; }
      this._buf = this._buf.slice(idx + 4);
      this._open = true;
      if (this.onopen) this.onopen();
    }
    this._parse();
  }

  _parse() {
    for (;;) {
      const b = this._buf;
      if (b.length < 2) return;
      const fin = (b[0] & 0x80) !== 0;
      const opcode = b[0] & 0x0f;
      const masked = (b[1] & 0x80) !== 0;
      let len = b[1] & 0x7f;
      let off = 2;
      if (len === 126) { if (b.length < off + 2) return; len = b.readUInt16BE(off); off += 2; }
      else if (len === 127) { if (b.length < off + 8) return; len = Number(b.readBigUInt64BE(off)); off += 8; }
      let mask = null;
      if (masked) { if (b.length < off + 4) return; mask = b.slice(off, off + 4); off += 4; }
      if (b.length < off + len) return;
      let payload = b.slice(off, off + len);
      if (masked) { const p = Buffer.alloc(len); for (let i = 0; i < len; i++) p[i] = payload[i] ^ mask[i & 3]; payload = p; }
      this._buf = b.slice(off + len);

      if (opcode === 0x8) { this.close(); return; }
      if (opcode === 0x9) { this._send(0xA, payload); continue; }
      if (opcode === 0xA) continue;
      if (opcode === 0x1 || opcode === 0x2) {
        if (fin) this._emit(payload, opcode);
        else { this._frag = [payload]; this._fragOp = opcode; }
      } else if (opcode === 0x0) {
        this._frag.push(payload);
        if (fin) { this._emit(Buffer.concat(this._frag), this._fragOp); this._frag = []; }
      }
    }
  }

  _emit(payload, opcode) {
    if (!this.onmessage) return;
    this.onmessage({ data: opcode === 0x1 ? payload.toString('utf8') : payload });
  }

  send(str) { this._send(0x1, Buffer.from(String(str), 'utf8')); }

  _send(opcode, payload) {
    if (!this._open) return;
    const mask = crypto.randomBytes(4);
    const l = payload.length;
    let header;
    if (l < 126) { header = Buffer.alloc(2); header[1] = 0x80 | l; }
    else if (l < 65536) { header = Buffer.alloc(4); header[1] = 0x80 | 126; header.writeUInt16BE(l, 2); }
    else { header = Buffer.alloc(10); header[1] = 0x80 | 127; header.writeBigUInt64BE(BigInt(l), 2); }
    header[0] = 0x80 | opcode;
    const masked = Buffer.alloc(l);
    for (let i = 0; i < l; i++) masked[i] = payload[i] ^ mask[i & 3];
    this._sock.write(Buffer.concat([header, mask, masked]));
  }

  close() { if (this._closed) return; this._closed = true; try { this._sock.end(); } catch (_) {} }
}

module.exports = MiniWebSocket;
