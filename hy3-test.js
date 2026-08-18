#!/usr/bin/env node
'use strict';
// 独立对话自检脚本（取代旧 hy3-test.ps1）。
// 自动从 .env 读取 API_KEY，向本地代理发一次 chat/completions，打印结果。
const fs = require('fs');
const path = require('path');

function loadEnvValue(name) {
  const f = path.join(__dirname, '.env');
  if (!fs.existsSync(f)) return '';
  let raw = fs.readFileSync(f, 'utf8');
  if (raw.charCodeAt(0) === 0xFEFF) raw = raw.slice(1); // strip UTF-8 BOM
  const re = new RegExp('^\\s*' + name + '\\s*=\\s*(.*)$');
  for (const line of raw.split(/\r?\n/)) {
    const m = line.match(re);
    if (m) return m[1].trim().replace(/^["']|["']$/g, '');
  }
  return '';
}

const PORT = parseInt(process.env.PORT || loadEnvValue('PORT') || '8910', 10);
const MODEL = process.env.MODEL || loadEnvValue('MODEL') || 'hunyuan-3';
const API_KEY = loadEnvValue('API_KEY') || process.env.API_KEY || '';
const base = `http://127.0.0.1:${PORT}/v1`;
const body = { model: MODEL, messages: [{ role: 'user', content: 'ping' }], stream: false };

const headers = { 'Content-Type': 'application/json' };
if (API_KEY) headers['Authorization'] = `Bearer ${API_KEY}`;

(async () => {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 120000);
    const r = await fetch(`${base}/chat/completions`, { method: 'POST', headers, body: JSON.stringify(body), signal: ctrl.signal });
    clearTimeout(timer);
    const text = await r.text();
    let content = '';
    try { const j = JSON.parse(text); content = (j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || ''; } catch (e) { /* ignore */ }
    if (r.status === 200 && content) {
      const preview = content.length > 40 ? content.slice(0, 40) + '...' : content;
      console.log(`[成功] 测试通过：HTTP ${r.status}`);
      console.log(`[成功] 模型返回：${preview}`);
      console.log('[成功] hy3 免费通道已可用');
      console.log(`[成功] 地址：${base}   模型：${MODEL}`);
      process.exit(0);
    } else {
      console.log(`[失败] 测试未通过：HTTP ${r.status} 响应：${text.slice(0, 200)}`);
      if (r.status === 401) console.log('提示：客户端鉴权失败，请在请求头携带 Authorization: Bearer <API_KEY>（API_KEY 见 .env 或启动日志）');
      if (r.status === 503) console.log('提示：代理缺少 WB_ACCESS_TOKEN/WB_USER_ID，请检查 .env 或确认已登录 WorkBuddy');
      process.exit(1);
    }
  } catch (e) {
    console.log(`[失败] 无法连接代理：${e.message}`);
    console.log(`提示：请确认 ${base} 已启动（运行 node proxy.js 或 start-hy3.bat）`);
    process.exit(1);
  }
})();
