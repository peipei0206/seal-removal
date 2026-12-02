/*!
 * work.js —— 经典引擎的 Web Worker 封装
 *
 * 目的：把最耗时的 ClassicSeal.extract / postProcess 挪出主线程，
 * 处理大图时界面不再冻结（可滚动 / 可取消）。
 *
 * 协议：
 *   主→Worker  { id, kind:'extract'|'postprocess', w, h, opts, buf:Uint8ClampedArray, abuf?:Float32Array }
 *   Worker→主  { id, rgba:Uint8ClampedArray, alpha:Uint8ClampedArray, stats }   （rgba/alpha 以 transfer 回传）
 *   出错       { id, error:string }
 *
 * classic.js 是纯函数 UMD、不碰 DOM，importScripts 直接可用（会挂到 self.ClassicSeal）。
 */
importScripts('classic.js' + (self.location.search || ''));

self.onmessage = function (e) {
  var m = e.data;
  var res;
  try {
    var id = { data: m.buf, width: m.w, height: m.h };
    if (m.kind === 'postprocess') {
      res = self.ClassicSeal.postProcess(m.abuf, id, m.opts);
    } else {
      res = self.ClassicSeal.extract(id, m.opts);
    }
  } catch (err) {
    self.postMessage({ id: m.id, error: String((err && err.message) || err) });
    return;
  }
  var rgba = (res.rgba instanceof Uint8ClampedArray) ? res.rgba : new Uint8ClampedArray(res.rgba);
  var alpha = (res.alpha instanceof Uint8ClampedArray) ? res.alpha : new Uint8ClampedArray(res.alpha);
  self.postMessage(
    { id: m.id, rgba: rgba, alpha: alpha, stats: res.stats },
    [rgba.buffer, alpha.buffer]
  );
};
