@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"

echo ============================================
echo   hy3 免费通道启动器
echo ============================================

where node >nul 2>nul
if errorlevel 1 (
  echo [失败] 未找到 node，请先安装 Node.js
  goto :fail
)

echo [1/4] 读取 WorkBuddy 登录态并写入 .env ...
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0hy3-env.ps1"
if errorlevel 1 goto :fail

echo [2/4] 停止旧的 hy3 进程（端口 8910）...
powershell -NoProfile -ExecutionPolicy Bypass -Command "$c=Get-NetTCPConnection -State Listen -LocalPort 8910 -ErrorAction SilentlyContinue; if($c){Stop-Process -Id $c.OwningProcess -Force -ErrorAction SilentlyContinue; Write-Host ('已停止 pid '+$c.OwningProcess)}else{Write-Host '无旧进程'}"

echo [3/4] 启动 hy3 代理 ...
powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath 'node' -ArgumentList 'proxy.js' -WorkingDirectory '%~dp0' -WindowStyle Hidden -RedirectStandardOutput '%~dp0hy3.out.log' -RedirectStandardError '%~dp0hy3.err.log'"
timeout /t 3 /nobreak >nul

echo [4/4] 自动测试 ...
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0hy3-test.ps1"
if errorlevel 1 goto :fail

echo.
echo 完成：hy3 服务运行中 http://127.0.0.1:8910/v1 （模型：hy3）
echo 如测试失败，请查看 hy3.out.log / hy3.err.log
powershell -NoProfile -ExecutionPolicy Bypass -Command "$c=Get-NetTCPConnection -State Listen -LocalPort 8910 -ErrorAction SilentlyContinue; if($c){Write-Host ('hy3 pid: '+$c.OwningProcess)}else{Write-Host 'hy3 pid: 未监听'}"
echo.
echo 窗口保持打开 - 服务在后台运行中。
echo 按任意键关闭本窗口（服务继续运行）。
pause >nul
goto :eof

:fail
echo [失败] 启动/测试失败，请查看上方错误信息。
echo.
pause >nul
exit /b 1
