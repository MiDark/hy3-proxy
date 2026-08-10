[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Continue'
$port = 8910
$base = "http://127.0.0.1:$port/v1"
$body = '{"model":"hy3","messages":[{"role":"user","content":"ping"}],"stream":false}'
try {
  $r = Invoke-WebRequest -Uri "$base/chat/completions" -Method Post -ContentType 'application/json' -Body $body -TimeoutSec 120 -UseBasicParsing
  $json = $null
  try { $json = $r.Content | ConvertFrom-Json } catch {}
  $content = if ($json -and $json.choices -and $json.choices[0].message.content) { [string]$json.choices[0].message.content } else { '' }
  if ($r.StatusCode -eq 200 -and $content) {
    $preview = if ($content.Length -gt 40) { $content.Substring(0, 40) + '...' } else { $content }
    Write-Host "[成功] 测试通过：HTTP $($r.StatusCode)" -ForegroundColor Green
    Write-Host "[成功] 模型返回：$preview" -ForegroundColor Green
    Write-Host "[成功] hy3 免费通道已可用" -ForegroundColor Green
    Write-Host "[成功] 地址：$base   模型：hy3" -ForegroundColor Green
    exit 0
  } else {
    $preview = if ($r.Content.Length -gt 200) { $r.Content.Substring(0, 200) } else { $r.Content }
    Write-Host "[失败] 测试未通过：HTTP $($r.StatusCode) 响应：$preview" -ForegroundColor Red
    exit 1
  }
} catch {
  $resp = $_.Exception.Response
  if ($resp) {
    $code = [int]$resp.StatusCode
    $msg = ''
    try {
      $stream = $resp.GetResponseStream()
      $reader = New-Object IO.StreamReader($stream)
      $msg = $reader.ReadToEnd()
    } catch {}
    if ($msg.Length -gt 200) { $msg = $msg.Substring(0, 200) }
    Write-Host "[失败] 上游返回 HTTP $code ：$msg" -ForegroundColor Red
    if ($code -eq 401) { Write-Host "提示：token 无效或已过期，请先登录 WorkBuddy，再重跑 start-hy3.bat" -ForegroundColor Yellow }
    if ($code -eq 503) { Write-Host "提示：代理缺少 WB_ACCESS_TOKEN/WB_USER_ID，请检查 .env" -ForegroundColor Yellow }
  } else {
    Write-Host "[失败] 无法连接代理：$($_.Exception.Message)" -ForegroundColor Red
    Write-Host "提示：请确认 127.0.0.1:$port 已启动（查看 hy3.out.log / hy3.err.log）" -ForegroundColor Yellow
  }
  exit 1
}
