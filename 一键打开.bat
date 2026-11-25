@echo off
cd /d "%~dp0"
title 逐句跟读 - 本地服务
echo 正在启动逐句跟读工具...
where python >nul 2>nul
if not errorlevel 1 goto HASPY
echo 未检测到 Python，无法启动方案库服务。
echo 请安装 Python 或把 python.exe 加入 PATH 后重试。
pause
exit /b

:HASPY
echo 方案存放在本文件夹的「方案库」目录中。
echo 浏览器将自动打开；关闭此黑色窗口即停止服务。
python server.py 8899
