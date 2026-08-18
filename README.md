# hy3-proxy

把 WorkBuddy 客户端里免费的 **hy3**（腾讯混元 3，Hunyuan 3）反代成本地 OpenAI 兼容 API。

- 上游：WorkBuddy 官方网关 `https://copilot.tencent.com/v2/chat/completions`
- 鉴权：`Authorization: Bearer <WorkBuddy accessToken>` + `X-User-Id`
- 端点：`/v1/chat/completions`、`/v1/responses`（Responses 自动转换，非流式自动合并 SSE）
- 特性：流式/非流式、工具调用、上下文裁剪（默认 180K，`MAX_INPUT_TOKENS` 可调）、一键 bat 启动 + 自动测试

## 原理

WorkBuddy 客户端里 hy3 的免费额度（活动 `hy3-free-trial-202608`）通过官方网关提供服务。
本代理用你的 WorkBuddy 登录态（token + uid）直连官方网关，并转换为 OpenAI 兼容协议，
因此 Codex、Trae、Cherry Studio 等客户端可以直接使用。

## 配置

复制 `.env.example` 为 `.env`：

```
PORT=8910
UPSTREAM_URL=https://copilot.tencent.com/v2/chat/completions
MODEL=hy3
MAX_INPUT_TOKENS=180000
WB_ACCESS_TOKEN=
WB_USER_ID=
```

- `WB_ACCESS_TOKEN` / `WB_USER_ID`：WorkBuddy 登录态。
  运行 `start-hy3.bat` 会自动从 WorkBuddy 客户端登录文件读取并写入 `.env`（Windows）；
  也可以手动填写。
- token 过期后：先在 WorkBuddy 客户端登录一次，再重跑 `start-hy3.bat`。

## 启动与测试

```bash
node proxy.js
```

Windows 一键脚本（自动读登录态 -> 写 .env -> 停旧进程 -> 启动 -> 自动测试）：

```bat
start-hy3.bat
```

手动测试：

```bash
curl http://127.0.0.1:8910/v1/models
curl http://127.0.0.1:8910/v1/chat/completions -H "Content-Type: application/json" \
  -d '{"model":"hy3","messages":[{"role":"user","content":"ping"}],"stream":false}'
curl http://127.0.0.1:8910/v1/responses -H "Content-Type: application/json" \
  -d '{"model":"hy3","input":"ping","stream":false}'
```

客户端配置：

```
Base URL:  http://127.0.0.1:8910/v1
API Key:   任意非空（本代理不校验）
Model:     hy3
```

## 日志

代理运行时会写入以下文件（位于项目目录）：

| 文件 | 内容 |
|------|------|
| `hy3-debug.log` | 每条请求的元数据：路由、是否流式、模型、tools 数量、各消息角色/长度/前 160 字符、上游状态码、内容过滤标记，带 `reqId` 关联 |
| `hy3-error.log` | 结构化错误日志（JSON）：代理内部异常（含 stack）、上游非 200 错误正文（`upstream_body`）、内容过滤命中，带 `reqId` 关联 |
| `hy3-requests.log` | 仅当请求带 `tools` 时记录完整请求体 |
| `hy3.out.log` / `hy3.err.log` | 由 `start-hy3.bat` 重定向的 node stdout/stderr |

排障时，先用报错时间或客户端拿到的 `req_xxx` id 在 `hy3-error.log` 与 `hy3-debug.log` 中交叉定位同一次请求。

**日志轮转**：`hy3-debug.log` / `hy3-error.log` / `hy3-requests.log` 在超过单文件大小上限、或跨天时会自动切卷，归档文件**按日期标记命名**（不再用 `.1/.2`）：

- 当天首次切卷：`hy3-error.log.2026-08-18`
- 同一天多次切卷：追加时间后缀 `hy3-error.log.2026-08-18-143500`
- 超过保留份数的最旧归档按日期自动删除

可通过环境变量调整：

```
MAX_LOG_BYTES=5242880     # 单文件上限（字节），默认 5MB（下限 64KB）
MAX_LOG_BACKUPS=30        # 保留的日期归档份数，默认 30（约一个月）
```

> `.env`、`*.log` 等已被 `.gitignore` 忽略，请勿提交凭证与日志。

## 说明与免责声明

- hy3 免费活动有期限（`hy3-free-trial-202608`），结束时间以上游为准。
- 上游仅支持流式（非流式请求返回 `code 11101`），本代理对非流式客户端自动合并 SSE。
- 上游内容安全策略较严格，本代理会把 Codex 类 agent 系统提示替换为中立系统提示以避免误拦截。
- 请遵守 WorkBuddy / 腾讯云相关服务条款；token 属于敏感信息，请勿公开。

## License

MIT
