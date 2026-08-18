const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { Transform } = require('stream');

// ---------- env ----------
function loadEnv() {
  const f = path.join(__dirname, '.env');
  if (!fs.existsSync(f)) return;
  for (const line of fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
  }
}
loadEnv();

const PORT = parseInt(process.env.PORT || '8910', 10);
const UPSTREAM_URL = process.env.UPSTREAM_URL || 'https://copilot.tencent.com/v2/chat/completions';
const MODEL = process.env.MODEL || 'hy3';
const up = new URL(UPSTREAM_URL);

// ---------- auth from env only ----------
let AUTH = { token: process.env.WB_ACCESS_TOKEN || '', uid: process.env.WB_USER_ID || '' };

// ---------- context budget (hy3 = 192k input / 64k output) ----------
const configuredMaxInputTokens = parseInt(process.env.MAX_INPUT_TOKENS || '180000', 10);
const MAX_INPUT_TOKENS = Number.isFinite(configuredMaxInputTokens) ? Math.max(1024, configuredMaxInputTokens) : 180000;

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 64 * 1024 * 1024) { req.destroy(); reject(new Error('body too large')); } });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}
// ---------- log rotation (date-stamped archives) ----------
// Each log file is rotated when it exceeds MAX_LOG_BYTES OR when the calendar
// day changes (so you naturally get one archive per day). Archives are named
// with a date marker instead of .1/.2, e.g. hy3-error.log.2026-08-18; if more
// than one rotation happens on the same day, a time suffix is appended
// (hy3-error.log.2026-08-18-143500). Oldest archives beyond MAX_LOG_BACKUPS
// are pruned. Never throws.
const MAX_LOG_BYTES = Math.max(64 * 1024, parseInt(process.env.MAX_LOG_BYTES || '5242880', 10)); // default 5MB
const MAX_LOG_BACKUPS = Math.max(1, parseInt(process.env.MAX_LOG_BACKUPS || '30', 10)); // keep ~30 date archives
function pad2(n) { return String(n).padStart(2, '0'); }
function dateStampOf(d) { return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; }
function rotatedNameFor(file, dayStr, now) {
  const base = `${file}.${dayStr}`;
  // same-day extra rotations get a time suffix instead of .1/.2
  return fs.existsSync(base) ? `${base}-${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}` : base;
}
function pruneLogBackups(dir, prefix) {
  try {
    const entries = fs.readdirSync(dir)
      .filter((n) => n.startsWith(prefix) && n.length > prefix.length)
      .sort(); // lexicographic order == chronological order for date names
    while (entries.length > MAX_LOG_BACKUPS) {
      const oldest = entries.shift();
      try { fs.unlinkSync(path.join(dir, oldest)); } catch (e) { /* skip */ }
    }
  } catch (e) { /* never break */ }
}
function rotateLogIfNeeded(file) {
  try {
    if (!fs.existsSync(file)) return;
    const stat = fs.statSync(file);
    const now = new Date();
    const dayStr = dateStampOf(stat.mtime); // archive named after the log's own day
    const sizeExceeded = stat.size >= MAX_LOG_BYTES;
    const dayChanged = dayStr !== dateStampOf(now);
    if (!sizeExceeded && !dayChanged) return;
    fs.renameSync(file, rotatedNameFor(file, dayStr, now));
    pruneLogBackups(path.dirname(file), path.basename(file) + '.');
  } catch (e) { /* never break the proxy on log rotation */ }
}
function appendLogRotated(file, line) {
  try {
    rotateLogIfNeeded(file);
    fs.appendFileSync(file, line + '\n', 'utf8');
  } catch (e) { /* never break the proxy on logging */ }
}

function logDebug(route, body, upStatus, respSnippet, id) {
  try {
    if (Array.isArray(body?.tools) && body.tools.length > 0) {
      appendLogRotated(path.join(__dirname, 'hy3-requests.log'), JSON.stringify({ t: new Date().toISOString(), route, body }));
    }
    const rec = {
      t: new Date().toISOString(),
      id: id || undefined,
      route,
      stream: !!body?.stream,
      model: body?.model || MODEL,
      tools: Array.isArray(body?.tools) ? body.tools.length : undefined,
      messages: Array.isArray(body?.messages) ? body.messages.map((m) => ({
        role: m?.role,
        len: typeof m?.content === 'string' ? m.content.length : JSON.stringify(m?.content || '').length,
        head: typeof m?.content === 'string' ? m.content.slice(0, 160) : '',
        tool_calls: Array.isArray(m?.tool_calls) ? m.tool_calls.map((t) => t.function?.name) : undefined,
      })) : undefined,
      upStatus,
      resp: respSnippet ? respSnippet.slice(0, 300) : '',
    };
    appendLogRotated(path.join(__dirname, 'hy3-debug.log'), JSON.stringify(rec));
  } catch (e) { /* debug log must never break the proxy */ }
}

// ---------- content filter detection ----------
// Upstream (Tencent) enforces a strict content-safety policy. We only *detect*
// and *log* filtered responses; the proxy never blocks or rewrites them.
const CF_TEXT_HINTS = ['敏感', 'content_filter', 'content filter', 'sensitive content'];
function isContentFilteredChat(chat) {
  if (chat?.choices?.[0]?.finish_reason === 'content_filter') return true;
  const text = chat?.choices?.[0]?.message?.content || '';
  const lower = text.toLowerCase();
  return CF_TEXT_HINTS.some((k) => lower.includes(k.toLowerCase()));
}
// Scans a raw upstream SSE byte stream and logs a single marker if the
// upstream signals content filtering mid-stream. Used for streaming routes
// where we cannot run isContentFilteredChat (no merged object available yet).
function makeFilterScanTransform(route, body) {
  let flagged = false;
  return new Transform({
    transform(chunk, _enc, cb) {
      if (!flagged) {
        const s = chunk.toString('utf8');
        if (s.includes('content_filter')) {
          flagged = true;
          console.warn(`[hy3][${route}] content_filter detected in upstream SSE stream`);
          logDebug(route, body, 200, 'CONTENT_FILTER(stream)');
        }
      }
      cb(null, chunk);
    },
  });
}

// ---------- error logging ----------
// Dedicated structured error log for post-mortem / error analysis. Never throws.
function logError(route, id, payload) {
  try {
    const rec = {
      t: new Date().toISOString(),
      level: 'error',
      route,
      id: id || null,
      ...(typeof payload === 'string' ? { message: payload } : (payload || {})),
    };
    appendLogRotated(path.join(__dirname, 'hy3-error.log'), JSON.stringify(rec));
  } catch (e) { /* never break the proxy */ }
}

function sendJson(res, status, obj) {
  const b = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(b) });
  res.end(b);
}
function randomId(prefix) { return `${prefix || 'id'}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`; }

function upstreamRequest(body, callback) {
  const payload = Buffer.from(JSON.stringify(body));
  const headers = {
    'Content-Type': 'application/json',
    'Content-Length': payload.length,
    'Authorization': `Bearer ${AUTH.token}`,
    'X-User-Id': AUTH.uid,
  };
  const req = https.request(up, { method: 'POST', headers }, callback);
  req.on('error', (e) => { console.warn('[hy3] upstream error:', e.message); });
  req.end(payload);
  return req;
}

// ---------- SSE parsing ----------
async function* sseLines(body) {
  let buf = Buffer.alloc(0);
  for await (const chunk of body) {
    buf = Buffer.concat([buf, chunk]);
    let idx;
    while ((idx = buf.indexOf(0x0a)) >= 0) {
      const line = buf.slice(0, idx).toString('utf8').replace(/\r$/, '');
      buf = buf.slice(idx + 1);
      if (line.startsWith('data:')) {
        const d = line.slice(5).trim();
        if (d && d !== '[DONE]') yield d;
      }
    }
  }
  const rest = buf.toString('utf8').replace(/\r$/, '').trim();
  if (rest.startsWith('data:')) {
    const d = rest.slice(5).trim();
    if (d && d !== '[DONE]') yield d;
  }
}

// ---------- Codex system prompt sanitization ----------
const SAFE_SYSTEM = ("You are an AI coding assistant. You help the user complete tasks in their workspace. "
  + "You can use the provided tools to run commands, read and write files, search the web, and browse pages. "
  + "Be precise, safe, and helpful. Work step by step: understand the request, plan, act, verify, and report. "
  + "Follow the user's instructions. Reply in the user's language when appropriate.");
function isCodexSystemPrompt(content) {
  if (typeof content !== 'string') return false;
  const text = content.trimStart();
  return text.startsWith('You are a coding agent running in the Codex CLI')
    || text.startsWith('You are Codex, an agent based on GPT-5')
    || text.startsWith('You are Codex, an AI coding assistant')
    || (content.length > 3000 && (content.includes('Codex CLI') || content.includes('agentic coding')));
}
function sanitizeSystemMessages(messages) {
  if (!Array.isArray(messages)) return messages;
  let replaced = 0;
  const out = messages.map((m) => {
    if (m && (m.role === 'system' || m.role === 'developer') && isCodexSystemPrompt(m.content)) {
      replaced += 1;
      return { ...m, role: 'system', content: SAFE_SYSTEM };
    }
    return m;
  });
  if (replaced) console.warn(`[hy3] sanitized ${replaced} Codex system prompt message(s) -> safe system prompt`);
  return out;
}

// ---------- context trimming (ported from gpt-5.6-sol proxy) ----------
function estimateTokens(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '');
  let ascii = 0;
  let nonAscii = 0;
  for (const ch of text) {
    if (ch.codePointAt(0) <= 0x7f) ascii += 1;
    else nonAscii += 1;
  }
  return Math.ceil(ascii / 4 + nonAscii * 1.2);
}
function groupConversationMessages(messages) {
  const groups = [];
  let current = null;
  for (const m of messages) {
    if (m?.role === 'tool') {
      if (!current) { current = []; groups.push(current); }
      current.push(m);
    } else {
      current = [m];
      groups.push(current);
    }
  }
  return groups;
}
function trimConversationMessages(messages, budgetTokens) {
  if (!Array.isArray(messages) || !messages.length) return { messages: messages || [], trimmed: 0, estimatedTokens: 0 };
  const groups = groupConversationMessages(messages);
  const costs = groups.map((g) => estimateTokens(g) + 4);
  const required = new Set([0, groups.length - 1]);
  for (let i = groups.length - 1; i >= 1; i -= 1) {
    if (groups[i].some((m) => m?.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length)) {
      required.add(i);
      break;
    }
  }
  const notice = { role: 'developer', content: '[Proxy context management omitted older message(s).]' };
  const noticeTokens = estimateTokens(notice) + 8;
  const requiredTokens = [...required].reduce((sum, i) => sum + costs[i], 0);
  if (requiredTokens + noticeTokens > budgetTokens) {
    const err = new Error(`current instructions and latest request exceed the proxy input budget (${requiredTokens + noticeTokens} > ${budgetTokens} estimated tokens)`);
    err.status = 400;
    throw err;
  }
  const selected = new Set(required);
  let used = requiredTokens;
  let boundary = false;
  for (let i = groups.length - 1; i >= 0; i -= 1) {
    if (selected.has(i)) continue;
    if (boundary || used + costs[i] + noticeTokens > budgetTokens) {
      boundary = true;
      continue;
    }
    selected.add(i);
    used += costs[i];
  }
  const kept = [];
  let trimmed = 0;
  groups.forEach((g, i) => {
    if (selected.has(i)) kept.push(...g);
    else trimmed += g.length;
  });
  if (trimmed) {
    const firstUnpinned = kept.findIndex((m) => m?.role !== 'system');
    kept.splice(firstUnpinned < 0 ? kept.length : firstUnpinned, 0, notice);
    used += noticeTokens;
  }
  return { messages: kept, trimmed, estimatedTokens: used };
}
function trimChatMessages(messages, label) {
  const trimmed = trimConversationMessages(messages, MAX_INPUT_TOKENS);
  if (trimmed.trimmed) {
    console.warn(`[hy3][${label}] omitted=${trimmed.trimmed} estimated_tokens=${trimmed.estimatedTokens} budget=${MAX_INPUT_TOKENS}`);
  }
  return trimmed.messages;
}

// ---------- Responses -> Chat ----------
function responsesInputToMessages(input) {
  const messages = [];
  if (typeof input === 'string') { if (input.trim()) messages.push({ role: 'user', content: input }); return messages; }
  if (!Array.isArray(input)) return messages;
  const roleMap = { user: 'user', assistant: 'assistant', system: 'system', developer: 'system' };
  for (const item of input) {
    if (!item || typeof item !== 'object' || item.type !== 'message') continue;
    const role = roleMap[item.role] || 'user';
    const parts = Array.isArray(item.content) ? item.content : (typeof item.content === 'string' ? [{ text: item.content }] : []);
    const text = parts.map((p) => (typeof p === 'string' ? p : p.text || '')).join('');
    if (text.trim()) messages.push({ role, content: text });
  }
  return messages;
}
function responsesToChat(req) {
  const chat = { model: MODEL, messages: responsesInputToMessages(req.input), stream: true };
  if (req.instructions && typeof req.instructions === 'string' && req.instructions.trim()) {
    chat.messages.unshift({ role: 'system', content: req.instructions });
  }
  if (req.max_output_tokens != null) chat.max_tokens = req.max_output_tokens;
  if (req.temperature !== undefined) chat.temperature = req.temperature;
  if (req.top_p !== undefined) chat.top_p = req.top_p;
  if (req.reasoning?.effort) chat.reasoning_effort = req.reasoning.effort;
  if (req.text?.format?.type === 'json_schema') chat.response_format = { type: 'json_schema', json_schema: req.text.format };
  else if (req.text?.format?.type === 'json_object') chat.response_format = { type: 'json_object' };
  if (Array.isArray(req.tools)) {
    const tools = [];
    for (const t of req.tools) {
      if (t && (t.type === 'function' || t.type === 'custom') && t.name) {
        tools.push({ type: 'function', function: { name: t.name, description: t.description || '', parameters: t.parameters || (t.input_schema || { type: 'object', properties: {} }) } });
      }
    }
    if (tools.length) chat.tools = tools;
  }
  if (req.tool_choice) {
    if (req.tool_choice === 'auto' || req.tool_choice === 'none' || req.tool_choice === 'required') chat.tool_choice = req.tool_choice;
    else if (req.tool_choice?.name) chat.tool_choice = { type: 'function', function: { name: req.tool_choice.name } };
  }
  return chat;
}

// ---------- Chat -> Responses ----------
function normalizeUsage(usage) {
  if (!usage) return { input_tokens: 0, output_tokens: 0, total_tokens: 0 };
  const input = usage.input_tokens ?? usage.prompt_tokens ?? 0;
  const output = usage.output_tokens ?? usage.completion_tokens ?? 0;
  return {
    input_tokens: input,
    input_tokens_details: usage.input_tokens_details || { cached_tokens: usage.prompt_tokens_details?.cached_tokens || 0 },
    output_tokens: output,
    output_tokens_details: usage.output_tokens_details || { reasoning_tokens: usage.completion_tokens_details?.reasoning_tokens || 0 },
    total_tokens: usage.total_tokens ?? input + output,
  };
}
function responseEnvelope(id, createdAt, model, status, output, usage, req) {
  return {
    id, object: 'response', created_at: createdAt, status, error: null,
    incomplete_details: status === 'incomplete' ? { reason: 'max_output_tokens' } : null,
    instructions: req.instructions ?? null, max_output_tokens: req.max_output_tokens ?? null, model, output,
    parallel_tool_calls: req.parallel_tool_calls ?? true, previous_response_id: null,
    reasoning: req.reasoning || { effort: null, summary: null }, store: req.store ?? false,
    temperature: req.temperature ?? null, text: req.text || { format: { type: 'text' } },
    tool_choice: req.tool_choice || 'auto', tools: Array.isArray(req.tools) ? req.tools : [],
    top_p: req.top_p ?? null, truncation: req.truncation || 'disabled', usage, metadata: req.metadata || {},
  };
}
async function mergeSSE(body) {
  const chat = { id: null, created: null, model: MODEL, choices: [{ index: 0, message: { role: 'assistant', content: '', reasoning_content: '' }, finish_reason: null }], usage: null };
  const calls = new Map();
  for await (const data of sseLines(body)) {
    let chunk;
    try { chunk = JSON.parse(data); } catch { continue; }
    chat.id ||= chunk.id; chat.created ||= chunk.created;
    const choice = chunk.choices && chunk.choices[0];
    if (!choice) continue;
    if (typeof choice.delta?.content === 'string') chat.choices[0].message.content += choice.delta.content;
    if (typeof choice.delta?.reasoning_content === 'string') chat.choices[0].message.reasoning_content += choice.delta.reasoning_content;
    if (Array.isArray(choice.delta?.tool_calls)) {
      for (const tc of choice.delta.tool_calls) {
        const i = tc.index || 0;
        if (!calls.has(i)) calls.set(i, { id: '', type: 'function', function: { name: '', arguments: '' } });
        const call = calls.get(i);
        if (tc.id) call.id = tc.id;
        if (tc.function?.name) call.function.name += tc.function.name;
        if (tc.function?.arguments) call.function.arguments += tc.function.arguments;
      }
    }
    if (choice.finish_reason) chat.choices[0].finish_reason = choice.finish_reason;
    if (chunk.usage) chat.usage = chunk.usage;
  }
  if (calls.size) chat.choices[0].message.tool_calls = [...calls.values()];
  return chat;
}
function chatToResponses(chat, req) {
  const choice = chat.choices?.[0] || {};
  const msg = choice.message || {};
  const output = [];
  for (const tc of msg.tool_calls || []) {
    output.push({ id: tc.id || randomId('fc'), type: 'function_call', status: 'completed', call_id: tc.id || randomId('call'), name: tc.function?.name || '', arguments: tc.function?.arguments || '' });
  }
  const parts = [];
  if (msg.content) parts.push({ type: 'output_text', text: msg.content, annotations: [], logprobs: [] });
  if (msg.reasoning_content) parts.unshift({ type: 'output_text', text: msg.reasoning_content, annotations: [], logprobs: [] });
  if (parts.length || !output.length) {
    output.push({ id: randomId('msg'), type: 'message', status: 'completed', role: 'assistant', content: parts });
  }
  const usage = normalizeUsage(chat.usage);
  const incomplete = choice.finish_reason === 'length';
  return responseEnvelope(chat.id || randomId('resp'), Math.floor((chat.created || Date.now() / 1000)), MODEL, incomplete ? 'incomplete' : 'completed', output, usage, req);
}

// ---------- Responses SSE streamer ----------
function createResponsesStreamer(model, req) {
  const rid = randomId('resp');
  const createdAt = Math.floor(Date.now() / 1000);
  let finished = false;
  let textItem = null;
  let text = '';
  let sawTool = false;
  const toolItems = new Map();
  let outputCount = 0;
  function sse(type, payload) { return `data: ${JSON.stringify({ type, ...payload })}\n\n`; }
  function snapshot(status, output, usage) { return responseEnvelope(rid, createdAt, model, status, output, usage || null, req); }
  function openText(phase) {
    if (textItem) return '';
    textItem = { id: randomId('msg'), outputIndex: outputCount++ };
    let out = sse('response.output_item.added', { output_index: textItem.outputIndex, item: { id: textItem.id, type: 'message', status: 'in_progress', role: 'assistant', content: [], ...(phase ? { phase } : {}) } });
    out += sse('response.content_part.added', { item_id: textItem.id, output_index: textItem.outputIndex, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } });
    return out;
  }
  function openTool(item) {
    item.opened = true;
    let out = sse('response.output_item.added', { output_index: item.outputIndex, item: { id: item.id, type: 'function_call', status: 'in_progress', call_id: item.callId, name: item.name, arguments: '' } });
    out += sse('response.function_call_arguments.delta', { item_id: item.id, output_index: item.outputIndex, delta: '' });
    return out;
  }
  return {
    async *stream(body) {
      let out = sse('response.created', { response: snapshot('in_progress', []) });
      out += sse('response.in_progress', { response: snapshot('in_progress', []) });
      yield out;
      out = '';
      let usage = null;
      for await (const data of sseLines(body)) {
        let chunk;
        try { chunk = JSON.parse(data); } catch { continue; }
        const choice = chunk.choices && chunk.choices[0];
        if (!choice) continue;
        if (Array.isArray(choice.delta?.tool_calls)) {
          for (const tc of choice.delta.tool_calls) {
            const i = tc.index || 0;
            if (!toolItems.has(i)) {
              toolItems.set(i, { index: i, id: randomId('fc'), callId: tc.id || randomId('call'), name: tc.function?.name || '', args: '', opened: false, outputIndex: outputCount++ });
            }
            const item = toolItems.get(i);
            if (tc.id && !item.callId.startsWith('call_') && item.callId === item.id) item.callId = tc.id;
            if (tc.function?.name && !item.name) item.name = tc.function.name;
            if (tc.function?.arguments) item.args += tc.function.arguments;
            if (!item.opened && item.name) { out += openTool(item); sawTool = true; }
            if (item.opened && item.args.length) {
              out += sse('response.function_call_arguments.delta', { item_id: item.id, output_index: item.outputIndex, delta: item.args });
              item.args = '';
            }
          }
        }
        if (typeof choice.delta?.content === 'string' && choice.delta.content) {
          out += openText();
          text += choice.delta.content;
          out += sse('response.output_text.delta', { item_id: textItem.id, output_index: textItem.outputIndex, content_index: 0, delta: choice.delta.content, logprobs: [] });
        }
        if (chunk.usage) usage = chunk.usage;
        if (out) { yield out; out = ''; }
      }
      // finalize
      let final = '';
      for (const item of [...toolItems.values()].sort((a, b) => a.index - b.index)) {
        if (!item.opened) { item.name ||= 'unknown_tool'; final += openTool(item); }
        final += sse('response.function_call_arguments.done', { item_id: item.id, output_index: item.outputIndex, arguments: item.args });
        final += sse('response.output_item.done', { output_index: item.outputIndex, item: { id: item.id, type: 'function_call', status: 'completed', call_id: item.callId, name: item.name, arguments: item.args } });
      }
      const output = [];
      if (textItem) {
        const part = { type: 'output_text', text, annotations: [] };
        final += sse('response.output_text.done', { item_id: textItem.id, output_index: textItem.outputIndex, content_index: 0, text, logprobs: [] });
        final += sse('response.content_part.done', { item_id: textItem.id, output_index: textItem.outputIndex, content_index: 0, part });
        const item = { id: textItem.id, type: 'message', status: 'completed', role: 'assistant', content: [part] };
        final += sse('response.output_item.done', { output_index: textItem.outputIndex, item });
        output.push(item);
      }
      for (const item of [...toolItems.values()].sort((a, b) => a.index - b.index)) {
        output.push({ id: item.id, type: 'function_call', status: 'completed', call_id: item.callId, name: item.name, arguments: item.args });
      }
      if (!output.length) {
        const emptyItem = { id: randomId('msg'), type: 'message', status: 'completed', role: 'assistant', content: [] };
        final += sse('response.output_item.added', { output_index: 0, item: emptyItem });
        final += sse('response.output_item.done', { output_index: 0, item: emptyItem });
        output.push(emptyItem);
      }
      final += sse('response.completed', { response: snapshot('completed', output, normalizeUsage(usage)) });
      yield final;
    },
  };
}

// ---------- server ----------
const server = http.createServer(async (req, res) => {
  try {
    const reqId = randomId('req');
    const url = (req.url || '').split('?')[0];
    if (req.method === 'GET' && (url === '/v1/models' || url === '/models')) {
      return sendJson(res, 200, { object: 'list', data: [{ id: MODEL, object: 'model', owned_by: 'tencent', created: 0 }] });
    }
    if (req.method !== 'POST') return sendJson(res, 405, { error: { message: 'method not allowed', type: 'invalid_request_error', code: 'method_not_allowed' } });
    if (!AUTH.token || !AUTH.uid) {
      logError('auth', reqId, { message: 'WorkBuddy auth not configured (WB_ACCESS_TOKEN/WB_USER_ID)', code: 'auth_missing' });
      return sendJson(res, 503, { error: { message: 'WorkBuddy auth not configured (WB_ACCESS_TOKEN/WB_USER_ID)', type: 'api_error', code: 'auth_missing' } });
    }

    if (url === '/v1/chat/completions' || url === '/chat/completions') {
      const raw = await readBody(req);
      let body;
      try { body = JSON.parse(raw); } catch { return sendJson(res, 400, { error: { message: 'invalid json body', type: 'invalid_request_error', code: 'invalid_request_body' } }); }
      const clientStream = body.stream === true;
      body.model = MODEL;
      body.stream = true;
      if (Array.isArray(body.messages)) {
        body.messages = body.messages.map((m) => (m && m.role === 'developer' ? { ...m, role: 'system' } : m));
      }
      body.messages = sanitizeSystemMessages(body.messages);
      try { body.messages = trimChatMessages(body.messages || [], 'chat'); }
      catch (e) { logError('chat', reqId, { stage: 'context_trim', message: e.message }); return sendJson(res, e.status || 400, { error: { message: e.message, type: 'invalid_request_error', code: 'context_length_exceeded' } }); }
      logDebug('chat', body, null, null, reqId);
      upstreamRequest(body, (upRes) => {
        if (upRes.statusCode !== 200) {
          const errChunks = [];
          upRes.on('data', (c) => errChunks.push(c));
          upRes.on('end', () => {
            const full = Buffer.concat(errChunks).toString('utf8');
            logError('chat', reqId, { status: upRes.statusCode, upstream_body: full.slice(0, 2000) });
          });
          logDebug('chat', body, upRes.statusCode, '', reqId);
          res.writeHead(upRes.statusCode || 502, { 'Content-Type': upRes.headers['content-type'] || 'application/json' });
          upRes.pipe(res);
          return;
        }
        if (clientStream) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no' });
          const scan = makeFilterScanTransform('chat', body);
          upRes.pipe(scan);
          scan.pipe(res);
          return;
        }
        mergeSSE(upRes).then((chat) => {
          if (isContentFilteredChat(chat)) logDebug('chat', body, 200, 'CONTENT_FILTER', reqId);
          sendJson(res, 200, chat);
        }).catch((e) => { logError('chat', reqId, { stage: 'merge_sse', message: e.message }); sendJson(res, 502, { error: { message: 'merge failed: ' + e.message, type: 'api_error', code: 'upstream_error' } }); });
      });
      return;
    }

    if (url === '/v1/responses' || url === '/responses') {
      const raw = await readBody(req);
      let body;
      try { body = JSON.parse(raw); } catch { return sendJson(res, 400, { error: { message: 'invalid json body', type: 'invalid_request_error', code: 'invalid_request_body' } }); }
      const chat = responsesToChat(body);
      const clientStream = body.stream === true;
      chat.messages = sanitizeSystemMessages(chat.messages);
      try { chat.messages = trimChatMessages(chat.messages, 'responses'); }
      catch (e) { logError('responses', reqId, { stage: 'context_trim', message: e.message }); return sendJson(res, e.status || 400, { error: { message: e.message, type: 'invalid_request_error', code: 'context_length_exceeded' } }); }
      logDebug('responses', chat, null, null, reqId);
      upstreamRequest(chat, (upRes) => {
        if (upRes.statusCode !== 200) {
          const errChunks = [];
          upRes.on('data', (c) => errChunks.push(c));
          upRes.on('end', () => {
            const full = Buffer.concat(errChunks).toString('utf8');
            logError('responses', reqId, { status: upRes.statusCode, upstream_body: full.slice(0, 2000) });
          });
          logDebug('responses', chat, upRes.statusCode, '', reqId);
          res.writeHead(upRes.statusCode || 502, { 'Content-Type': upRes.headers['content-type'] || 'application/json' });
          upRes.pipe(res);
          return;
        }
        if (!clientStream) {
          mergeSSE(upRes).then((chatRes) => {
            if (isContentFilteredChat(chatRes)) logDebug('responses', chat, 200, 'CONTENT_FILTER', reqId);
            sendJson(res, 200, chatToResponses(chatRes, body));
          }).catch((e) => { logError('responses', reqId, { stage: 'merge_sse', message: e.message }); sendJson(res, 502, { error: { message: 'responses merge failed: ' + e.message, type: 'api_error', code: 'upstream_error' } }); });
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no' });
        const scan = makeFilterScanTransform('responses', chat);
        upRes.pipe(scan);
        const streamer = createResponsesStreamer(MODEL, body);
        (async () => {
          try {
            for await (const out of streamer.stream(scan)) res.write(out);
            res.end();
          } catch (e) {
            logError('responses', reqId, { stage: 'responses_stream', message: String(e.message || e) });
            res.write(`data: ${JSON.stringify({ type: 'response.failed', response: { id: null, object: 'response', status: 'failed', error: { message: String(e.message || e), type: 'api_error', param: null, code: 'upstream_error' } } })}\n\n`);
            res.end();
          }
        })();
      });
      return;
    }

    return sendJson(res, 404, { error: { message: 'not found', type: 'invalid_request_error', code: 'not_found' } });
  } catch (e) {
    logError('server', reqId, { message: e.message, stack: e.stack });
    return sendJson(res, 500, { error: { message: e.message, type: 'api_error', code: 'internal_error' } });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`hy3 free-channel proxy listening on http://127.0.0.1:${PORT}/v1`);
  console.log(`upstream=${UPSTREAM_URL} model=${MODEL}`);
  console.log(`auth token=${AUTH.token ? 'set' : 'EMPTY'} user_id=${AUTH.uid ? 'set' : 'EMPTY'}`);
});
