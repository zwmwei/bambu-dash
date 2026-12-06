#!/usr/bin/env node
/**
 * 拓竹（Bambu Lab）打印机看板 · 局域网桥接服务
 *
 * 作用：打印机只开放 MQTT over TLS (8883)，浏览器无法直接连，
 *       这里做 MQTT -> WebSocket 的中转，同时托管看板页面。
 *
 * 状态与控制命令在各机型之间是通用的（P1/X1/P2/A/H2 都用同一套 topic）；
 * 唯一有实质差异的是摄像头通道，见 cam.js 里的 MODEL_CAM。
 *
 * 用法：
 *   node server.js              # 正常模式
 *   node server.js --mock       # 模拟数据模式（无需打印机）
 *   PORT=8848 PRINTER_IP=... PRINTER_CODE=... PRINTER_MODEL=P2S node server.js
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const url = require('url');
const os = require('os');

const mqtt = require('mqtt');
const { WebSocketServer } = require('ws');
const { Client: FTPClient } = require('basic-ftp');
const cam = require('./cam');
const discover = require('./discover');

const IDLE_MS = 60 * 1000;   // 无人观看 60s 后让摄像头进入静默
const PORT = parseInt(process.env.PORT || '8848', 10);
const WEB_DIR = path.join(__dirname, '..', 'web');
const MOCK = process.argv.includes('--mock');

/**
 * 服务端预置的打印机凭据（NAS / Docker 部署用）。
 * 配了这些环境变量后，前端不需要再填 IP 和访问码，打开就是连好的。
 * 访问码只留在服务端，不下发给浏览器。
 */
const PRESET = {
  ip: (process.env.PRINTER_IP || '').trim(),
  code: (process.env.PRINTER_CODE || '').trim(),
  serial: (process.env.PRINTER_SERIAL || '').trim(),
  // 型号只影响显示名和摄像头通道，留空按未指定处理
  model: (process.env.PRINTER_MODEL || '').trim().toUpperCase()
};

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json'
};

/* ------------------------------------------------------------------ */
/* 打印机会话                                                          */
/* ------------------------------------------------------------------ */
class PrinterSession {
  constructor(cfg) {
    this.cfg = cfg;
    this.client = null;
    this.serial = (cfg.serial || '').trim() || null;
    this.clients = new Set();
    this.lastData = 0;
    this.connected = false;
    this.retry = 0;
    this.timer = null;
    this.stopped = false;
    this.away = new WeakSet();
    this.mjpeg = 0;
    this.streams = new Set();
    this.idleTimer = null;
    this.cameraPaused = false;
  }

  attach(ws) {
    this.away.delete(ws);
    this.noteActivity();
    this.clients.add(ws);
    if (this.lastPayload) send(ws, this.lastPayload);
    send(ws, { type: 'state', online: this.connected });
  }

  detach(ws) {
    this.clients.delete(ws);
    this.away.delete(ws);
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.enterIdle(), IDLE_MS);
  }

  setPresence(ws, active) {
    if (active === false) this.away.add(ws); else this.away.delete(ws);
    if (active === false) {
      clearTimeout(this.idleTimer);
      this.idleTimer = setTimeout(() => this.enterIdle(), IDLE_MS);
    } else this.noteActivity();
  }

  activeViewers() {
    let n = this.mjpeg;
    for (const c of this.clients) {
      if (!this.away.has(c) && c.readyState === 1) n++;
    }
    return n;
  }

  noteActivity() {
    this.cameraPaused = false;
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.enterIdle(), IDLE_MS);
  }

  enterIdle() {
    if (this.activeViewers() > 0) return;
    this.cameraPaused = true;
    for (const h of this.streams) { try { h.kill(); } catch (e) {} }
    this.streams.clear();
    console.log('[idle] 无人观看，摄像头已暂停');
  }

  broadcast(obj) {
    const s = JSON.stringify(obj);
    for (const c of this.clients) {
      if (c.readyState === 1) c.send(s);
    }
  }

  start() {
    this.stopped = false;
    this.broadcast({ type: 'log', message: `连接 ${this.cfg.ip}:8883 …` });

    const opts = {
      host: this.cfg.ip,
      port: 8883,
      protocol: 'mqtts',
      username: 'bblp',
      password: this.cfg.code,
      rejectUnauthorized: false,      // 打印机用的是自签证书
      servername: this.cfg.ip,
      connectTimeout: 9000,
      reconnectPeriod: 0,             // 自己控制重连节奏
      clientId: 'bambuDash' + Math.random().toString(16).slice(2, 10),
      clean: true
    };

    this.client = mqtt.connect(opts);

    this.client.on('connect', () => {
      this.connected = true;
      this.retry = 0;
      this.broadcast({ type: 'state', online: true });
      this.broadcast({ type: 'log', message: 'MQTT 已连接' });

      // 注意：MQTT 规定 PUBLISH 的 topic 不能含通配符，所以只能订阅通配，
      // 未知序列号时先订阅 device/# ，从 topic 里反解出来。
      const topic = this.serial ? `device/${this.serial}/report` : 'device/#';
      this.client.subscribe(topic, { qos: 0 }, (err) => {
        if (err) this.broadcast({ type: 'error', message: '订阅失败：' + err.message });
        else this.broadcast({ type: 'log', message: '已订阅 ' + topic });
      });

      // 已知序列号才能触发全量推送
      if (this.serial) this.pushall();
      this.warmup = setInterval(() => {
        if (Date.now() - this.lastData > 8000) this.pushall();
      }, 6000);
      setTimeout(() => clearInterval(this.warmup), 24000);
    });

    this.client.on('message', (topic, buf) => {
      const m = /^device\/([^/]+)\/report$/.exec(topic);
      if (!m) return;
      const serial = m[1];
      if (!this.serial) {
        this.serial = serial;
        this.broadcast({ type: 'log', message: '识别到序列号 ' + serial });
        this.pushall();
      }
      let data;
      try { data = JSON.parse(buf.toString('utf8')); } catch (e) { return; }
      if (!data.print) return;

      const p = data.print;
      // 只转发状态推送，ack 类消息忽略（避免把 ack 当状态）
      const isStatus = p.command === 'push_status' || p.command === undefined ||
        typeof p.gcode_state === 'string' || typeof p.mc_percent === 'number';
      if (!isStatus) {
        // 命令回执：把「校验失败」翻译清楚，让前端知道是开发者模式没开
        if (p.command && p.result !== undefined) {
          const verifyFail = p.err_code === 84033543 || /verify failed/i.test(p.reason || '');
          this.broadcast({
            type: 'ack', cmd: p.command, ok: p.result === 'success',
            err: p.err_code || 0, reason: p.reason || '', verifyFail
          });
        }
        return;
      }

      this.lastData = Date.now();
      const payload = { type: 'status', serial, print: p };
      this.lastPayload = payload;
      this.broadcast(payload);
    });

    this.client.on('error', (err) => {
      this.broadcast({ type: 'error', message: 'MQTT 错误：' + err.message });
    });

    this.client.on('close', () => {
      this.connected = false;
      this.broadcast({ type: 'state', online: false });
      if (!this.stopped) this.scheduleReconnect();
    });
  }

  scheduleReconnect() {
    clearTimeout(this.timer);
    const delay = Math.min(15000, 2000 * Math.pow(1.6, this.retry++));
    this.timer = setTimeout(() => {
      if (this.stopped) return;
      this.broadcast({ type: 'log', message: `${Math.round(delay / 1000)}s 后重连…` });
      this.teardown();
      this.start();
    }, delay);
  }

  pushall() {
    if (!this.client || !this.client.connected) return;
    if (!this.serial) return;   // 序列号未知时无法发布（topic 不能带通配符）
    this.client.publish(`device/${this.serial}/request`, JSON.stringify({
      pushing: { sequence_id: '0', command: 'pushall' }
    }));
  }

  command(obj) {
    if (!this.client || !this.client.connected || !this.serial) {
      this.broadcast({ type: 'error', message: '未连接，命令未发送' });
      return;
    }
    this.client.publish(`device/${this.serial}/request`, JSON.stringify(obj));
  }

  teardown() {
    this.stopped = true;
    clearTimeout(this.timer);
    clearTimeout(this.idleTimer);
    for (const h of this.streams) { try { h.kill(); } catch (e) {} }
    this.streams.clear();
    clearInterval(this.warmup);
    if (this.client) {
      try { this.client.removeAllListeners(); this.client.end(true); } catch (e) {}
      this.client = null;
    }
    this.connected = false;
  }
}

/* ------------------------------------------------------------------ */
/* 模拟会话（--mock 或前端演示用）                                      */
/* ------------------------------------------------------------------ */
class MockSession {
  constructor() {
    this.clients = new Set();
    this.p = 42;
    this.timer = setInterval(() => this.tick(), 1200);
  }
  attach(ws) { this.clients.add(ws); send(ws, { type: 'state', online: true }); this.emit(); }
  detach(ws) { this.clients.delete(ws); }
  broadcast(obj) {
    const s = JSON.stringify(obj);
    for (const c of this.clients) if (c.readyState === 1) c.send(s);
  }
  emit() { this.broadcast(this.status()); }
  command() { }
  teardown() { clearInterval(this.timer); }
  tick() {
    this.p = Math.min(100, this.p + 0.25);
    if (this.p >= 100) this.p = 0;
    this.emit();
  }
  status() {
    const t = Date.now() / 1000;
    return {
      type: 'status', serial: 'MOCK0000000001',
      print: {
        command: 'push_status',
        gcode_state: this.p >= 100 ? 'FINISH' : 'RUNNING',
        mc_percent: Math.round(this.p),
        mc_remaining_time: Math.round((100 - this.p) * 1.8),
        layer_num: Math.round(this.p / 100 * 268),
        total_layer_num: 268,
        nozzle_temper: 219.6 + Math.sin(t / 3) * 1.2,
        nozzle_target_temper: 220,
        bed_temper: 59.8 + Math.sin(t / 5) * 0.4,
        bed_target_temper: 60,
        chamber_temper: 31.5 + Math.sin(t / 9) * 0.6,
        subtask_name: 'Benchy_' + (PRESET.model || 'P2S') + '_0.2mm_PLA.3mf',
        wifi_signal: '-49dBm',
        print_error: 0,
        spd_lvl: 2,
        cooling_fan_speed: '70',
        machine_type: PRESET.model || 'P2S',
        ams: {
          tray_now: '0',
          ams: [{
            humidity: '3', temp: '28.0',
            tray: [
              { tray_type: 'PLA', tray_color: 'E8E8E8FF', remain: 82 },
              { tray_type: 'PETG', tray_color: '1A6BD8FF', remain: 46 },
              { tray_type: 'PLA', tray_color: 'D8342BFF', remain: 15 },
              { tray_type: 'PLA-CF', tray_color: '2B2B2BFF', remain: 67 }
            ]
          }]
        }
      }
    };
  }
}

/* ------------------------------------------------------------------ */
/* WebSocket 消息处理                                                  */
/* ------------------------------------------------------------------ */
function send(ws, obj) {
  if (ws.readyState === 1) ws.send(JSON.stringify(obj));
}

let session = null;

function getSession(cfg) {
  if (MOCK) {
    if (!session) session = new MockSession();
    return session;
  }
  // 只是换了型号：摄像头通道跟着变，但 MQTT 连接没必要断掉重建
  if (session && session.cfg && session.cfg.ip === cfg.ip && session.cfg.code === cfg.code &&
      (session.cfg.serial || '') === (cfg.serial || '')) {
    if (cfg.model) session.cfg.model = cfg.model;
    return session;
  }
  if (session) session.teardown();
  session = new PrinterSession(cfg);
  session.start();
  session.noteActivity();
  return session;
}

/* ------------------------------------------------------------------ */
/* 局域网发现                                                           */
/* ------------------------------------------------------------------ */
// 原来这里用 SSDP（239.255.255.250:2021）广播找打印机，但实测 P2S 完全
// 不回应，mDNS 也没有广播。现在改为扫 8883 端口 + 读 TLS 设备证书，
// 顺带能把序列号一起拿到。实现和原因见 discover.js 顶部注释。
let lastScan = null;      // { at, result } 短时缓存，避免连点重复扫

async function findPrinters(prefix) {
  const now = Date.now();
  if (!prefix && lastScan && now - lastScan.at < 30000) return lastScan.result;
  const result = await discover.scan({ prefix: prefix || '' });
  if (!prefix) lastScan = { at: Date.now(), result };
  return result;
}

/* ------------------------------------------------------------------ */
/* HTTP 服务                                                           */
/* ------------------------------------------------------------------ */
const server = http.createServer(async (req, res) => {
  const u = url.parse(req.url, true);

  // 扫局域网找打印机：?prefix=192.168.1 可指定网段，不传则用本机网段
  if (u.pathname === '/api/discover') {
    if (MOCK) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        ok: true, printers: [], scanned: 0, ms: 0, mock: true,
        subnets: []
      }));
      return;
    }
    try {
      const prefix = String(u.query.prefix || '').trim();
      if (prefix && !/^\d{1,3}(\.\d{1,3}){1,2}$/.test(prefix)) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: '网段格式应为 192.168.1', printers: [] }));
        return;
      }
      const result = await findPrinters(prefix);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(result));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '扫描失败：' + e.message, printers: [] }));
    }
    return;
  }

  // 前端启动时问这里：服务端有没有预置凭据，能不能直接连
  if (u.pathname === '/api/config') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({
      ok: true,
      mock: MOCK,
      cam: cam.available(),
      autoConnect: !!PRESET.ip,      // 有 IP 就能连（访问码由服务端兜底）
      ip: PRESET.ip,
      serial: PRESET.serial,
      model: PRESET.model            // 空字符串 = 未指定，前端用下拉的默认值
    }));
    return;
  }

  // 打印机 FTPS 文件列表（implicit TLS 990，照搬 bambu-printer-mcp 的实现）
  if (u.pathname === '/api/files') {
    const cfg = session && session.cfg;
    const ip = (cfg && cfg.ip) || PRESET.ip;
    const code = (cfg && cfg.code) || PRESET.code;
    if (!ip || !code) { res.writeHead(503, {'Content-Type':'application/json'}); res.end(JSON.stringify({ok:false,error:'未连接打印机'})); return; }
    const client = new FTPClient(15000);
    try {
      await client.access({ host: ip, port: 990, user: 'bblp', password: code,
        secure: 'implicit', secureOptions: { rejectUnauthorized: false, host: ip } });
      const dirs = {};
      for (const dir of ['cache', 'timelapse', 'logs']) {
        try {
          const list = await client.list(dir);
          dirs[dir] = list.filter(x => !x.isDirectory)
            .map(x => ({ name: x.name, size: Number(x.size) || 0 }))
            .sort((a, b) => String(a.name).localeCompare(String(b.name)));
        } catch (e) { dirs[dir] = []; }
      }
      let root = [];
      try { root = (await client.list()).map(x => ({ name: x.name, size: Number(x.size) || 0, dir: !!x.isDirectory })); } catch (e) {}
      res.writeHead(200, {'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});
      res.end(JSON.stringify({ ok:true, root, directories: dirs }));
    } catch (e) {
      res.writeHead(500, {'Content-Type':'application/json; charset=utf-8'});
      res.end(JSON.stringify({ ok:false, error:String(e && e.message || e) }));
    } finally { client.close(); }
    return;
  }

  // 从打印机 FTPS 下载单个文件（延时摄影视频等）
  // GET /api/file?dir=timelapse&name=xxx.mp4
  if (u.pathname === '/api/file') {
    const cfg = session && session.cfg;
    const ip = (cfg && cfg.ip) || PRESET.ip;
    const code = (cfg && cfg.code) || PRESET.code;
    if (!ip || !code) { res.writeHead(503, {'Content-Type':'application/json'}); res.end(JSON.stringify({ok:false,error:'未连接打印机'})); return; }

    const dir = String(u.query.dir || '');
    const name = String(u.query.name || '');
    // 目录白名单 + 文件名防路径穿越
    const dirMap = { cache: 'cache', timelapse: 'timelapse', logs: 'logs', root: '' };
    if (!(dir in dirMap) || !name || /[/\\\x00]/.test(name) || name === '.' || name === '..') {
      res.writeHead(400, {'Content-Type':'application/json; charset=utf-8'});
      res.end(JSON.stringify({ok:false, error:'非法的文件参数'})); return;
    }
    const remote = dirMap[dir] ? (dirMap[dir] + '/' + name) : name;

    const client = new FTPClient(30000);
    let stream = null;
    try {
      await client.access({ host: ip, port: 990, user: 'bblp', password: code,
        secure: 'implicit', secureOptions: { rejectUnauthorized: false, host: ip } });
      // basic-ftp 的 download() 在这台 vsftpd 上有兼容问题；
      // downloadTo(writable) 实测可靠，用 PassThrough 转成可读流再回给浏览器。
      const { PassThrough } = require('stream');
      const pass = new PassThrough();
      stream = pass;
      client.downloadTo(pass, remote).catch((e) => { try { pass.destroy(e); } catch (e2) {} });

      const ext = (name.split('.').pop() || '').toLowerCase();
      const mime = { mp4:'video/mp4', avi:'video/x-msvideo', mov:'video/quicktime',
                     mkv:'video/x-matroska', '3mf':'model/3mf', gcode:'text/plain',
                     log:'text/plain', txt:'text/plain', png:'image/png', jpg:'image/jpeg' }[ext] || 'application/octet-stream';
      // RFC 5987：filename*=UTF-8''... 支持中文文件名
      const asciiName = name.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '');
      const encName = encodeURIComponent(name).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
      res.writeHead(200, {
        'Content-Type': mime,
        'Content-Disposition': "attachment; filename=\"" + asciiName + "\"; filename*=UTF-8''" + encName,
        'Cache-Control': 'no-store'
      });
      stream.on('error', () => { try { res.destroy(); } catch (e) {} });
      res.on('close', () => { try { stream.destroy(); } catch (e) {} });
      stream.pipe(res);
    } catch (e) {
      try { if (stream) stream.destroy(); } catch (e2) {}
      if (!res.headersSent) {
        res.writeHead(500, {'Content-Type':'application/json; charset=utf-8'});
        res.end(JSON.stringify({ok:false, error:String(e && e.message || e)}));
      } else { try { res.end(); } catch (e2) {} }
    } finally {
      // 传完再关控制连接，别提前掐断数据流
      res.on('close', () => { try { client.close(); } catch (e) {} });
    }
    return;
  }

  if (u.pathname === '/api/health') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      ok: true, mock: MOCK, cam: cam.available(), model: PRESET.model,
      camChannel: cam.channelOf(session && session.cfg),
      idle: !!(session && session.cameraPaused),
      viewers: session && session.activeViewers ? session.activeViewers() : 0,
      session: session ? { serial: session.serial, online: session.connected, ip: session.cfg && session.cfg.ip } : null
    }));
    return;
  }

  // 摄像头：单帧快照（APK / WebView 走这条）
  if (u.pathname === '/api/cam.jpg') {
    const cfg = session && session.cfg;
    if (!cfg || !cfg.ip) { res.writeHead(503, { 'Content-Type': 'text/plain' }); res.end('未连接打印机'); return; }
    try {
      const jpg = await cam.snapshot(cfg, parseInt(u.query.w || '960', 10));
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' });
      res.end(jpg);
    } catch (e) {
      const code = e.code === 'CAM_UNSUPPORTED' ? 501 : 504;
      res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('摄像头抓帧失败：' + e.message);
    }
    return;
  }

  // 摄像头：MJPEG 流（普通浏览器 <img> 直接播）
  if (u.pathname === '/api/cam.mjpg') {
    const cfg = session && session.cfg;
    if (!cfg || !cfg.ip) { res.writeHead(503, { 'Content-Type': 'text/plain' }); res.end('未连接打印机'); return; }
    session.noteActivity();
    session.mjpeg++;
    let released = false;
    const handle = cam.stream(cfg, req, res, {
      width: parseInt(u.query.w || '640', 10),
      fps: parseInt(u.query.fps || '12', 10),
      q: parseInt(u.query.q || '7', 10)
    });
    if (handle) session.streams.add(handle);
    const release = () => {
      if (released) return;
      released = true;
      session.mjpeg--;
      if (handle) session.streams.delete(handle);
      clearTimeout(session.idleTimer);
      session.idleTimer = setTimeout(() => session.enterIdle(), IDLE_MS);
    };
    req.on('close', release);
    req.on('aborted', release);
    res.on('close', release);
    return;
  }

  // 静态文件
  let p = decodeURIComponent(u.pathname);
  if (p === '/' || p === '') p = '/index.html';
  const file = path.normalize(path.join(WEB_DIR, p));
  if (!file.startsWith(WEB_DIR)) { res.writeHead(403); res.end('forbidden'); return; }

  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404');
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-cache'
    });
    res.end(data);
  });
});

const wss = new WebSocketServer({ server, path: '/ws' });

wss.on('connection', (ws) => {
  let sess = null;

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch (e) { return; }

    if (msg.type === 'connect') {
      // 前端没填访问码时，用服务端预置的（NAS 部署场景）
      const ip = (msg.ip || PRESET.ip || '').trim();
      const code = (msg.code || PRESET.code || '').trim();
      const serial = (msg.serial || PRESET.serial || '').trim();
      const model = (msg.model || PRESET.model || '').trim().toUpperCase();
      if (!ip || !code) {
        send(ws, { type: 'error', message: '缺少 IP 或访问码' });
        return;
      }
      sess = getSession({ ip, code, serial, model });
      sess.attach(ws);
    } else if (msg.type === 'presence') {
      if (sess) sess.setPresence(ws, msg.active !== false);
    } else if (msg.type === 'command') {
      if (sess) sess.command(msg.payload);
    }
  });

  ws.on('close', () => { if (sess) sess.detach(ws); });
  ws.on('error', () => { if (sess) sess.detach(ws); });
});

/* ------------------------------------------------------------------ */
function localIPs() {
  const out = [];
  const nets = os.networkInterfaces();
  for (const k of Object.keys(nets)) {
    for (const n of nets[k] || []) {
      if (n.family === 'IPv4' && !n.internal) out.push(n.address);
    }
  }
  return out;
}

server.listen(PORT, '0.0.0.0', () => {
  const ips = localIPs();

  // 预置了凭据就主动连上：这样摄像头接口和 /api/health 不依赖浏览器先连
  if (PRESET.ip && !MOCK) {
    try { getSession({ ip: PRESET.ip, code: PRESET.code, serial: PRESET.serial, model: PRESET.model }); } catch (e) {}
  }

  console.log('');
  console.log('  ╭──────────────────────────────────────────────╮');
  console.log('  │  拓竹打印机看板 · 桥接服务                    │');
  console.log('  ╰──────────────────────────────────────────────╯');
  console.log('');
  console.log('  本机访问   http://localhost:' + PORT);
  ips.forEach((ip) => console.log('  手机访问   http://' + ip + ':' + PORT));
  console.log('');
  console.log('  模式       ' + (MOCK ? '模拟数据（--mock）' : '真实打印机 MQTT/TLS 8883'));
  console.log('  机型       ' + (PRESET.model ? PRESET.model + '（摄像头通道 ' + cam.channelOf({ model: PRESET.model }) + '）'
    : '未指定（页面里可选，摄像头按 rtsps 尝试）'));
  console.log('  页面目录   ' + WEB_DIR);
  console.log('  预置凭据   ' + (PRESET.ip
    ? PRESET.ip + '（访问码' + (PRESET.code ? '已配置' : '缺失') + '，打开页面自动连接）'
    : '无（前端手动填写）'));
  console.log('  摄像头     ' + (cam.available() ? 'ffmpeg 就绪' : '未找到 ffmpeg，实时画面不可用'));
  console.log('');
  console.log('  按 Ctrl+C 停止');
  console.log('');
});
