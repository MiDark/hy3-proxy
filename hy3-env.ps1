[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$authFile = Join-Path $env:LOCALAPPDATA 'CodeBuddyExtension\Data\Public\auth\workbuddy-desktop.info'

function Decode-JwtSub([string]$token) {
  try {
    $parts = $token.Split('.')
    if ($parts.Count -lt 2) { return '' }
    $payload = $parts[1]
    $payload = $payload.Replace('-', '+').Replace('_', '/')
    switch ($payload.Length % 4) {
      2 { $payload += '==' }
      3 { $payload += '=' }
    }
    $json = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($payload)) | ConvertFrom-Json
    return [string]$json.sub
  } catch { return '' }
}

if (-not (Test-Path $authFile)) {
  Write-Host "[错误] 未找到 WorkBuddy 登录文件: $authFile" -ForegroundColor Red
  Write-Host "       请先打开 WorkBuddy 客户端并登录。"
  exit 1
}

$token = ''
$uid = ''
for ($i = 0; $i -lt 5; $i++) {
  try {
    # 必须以 UTF-8 读取：该登录文件含中文（昵称等），用默认编码(GBK/ANSI)读取会
    # 导致 JSON 解析失败、accessToken/uid 取不到。
    $jsonText = [System.IO.File]::ReadAllText($authFile, [System.Text.Encoding]::UTF8)
    $j = $jsonText | ConvertFrom-Json
    $token = [string]$j.auth.accessToken
    $uid = [string]$j.account.uid
    if ([string]::IsNullOrWhiteSpace($uid)) { $uid = Decode-JwtSub $token }
    if (-not [string]::IsNullOrWhiteSpace($token) -and -not [string]::IsNullOrWhiteSpace($uid)) { break }
  } catch { }
  Start-Sleep -Milliseconds 300
}

if ([string]::IsNullOrWhiteSpace($token) -or [string]::IsNullOrWhiteSpace($uid)) {
  Write-Host "[错误] 登录态缺少 accessToken/uid，请先在 WorkBuddy 客户端登录" -ForegroundColor Red
  exit 1
}

$envFile = Join-Path $dir '.env'
$lines = if (Test-Path $envFile) { @(Get-Content -LiteralPath $envFile) } else { @() }
$out = New-Object System.Collections.Generic.List[string]
foreach ($line in $lines) {
  if ($line -match '^\s*WB_ACCESS_TOKEN\s*=') { continue }
  if ($line -match '^\s*WB_USER_ID\s*=') { continue }
  $out.Add($line)
}
$out.Add("WB_ACCESS_TOKEN=$token")
$out.Add("WB_USER_ID=$uid")
[System.IO.File]::WriteAllLines($envFile, $out, (New-Object System.Text.UTF8Encoding($false)))
Write-Host "[完成] 已写入 .env: $envFile"
Write-Host "       WB_ACCESS_TOKEN 长度: $($token.Length)"
Write-Host "       WB_USER_ID: $uid"
exit 0
