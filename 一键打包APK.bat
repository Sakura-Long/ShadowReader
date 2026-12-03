@echo off
cd /d "%~dp0"
title 逐句跟读 - 打包 APK
echo ============================================
echo   逐句跟读 - 打包 Android APK（正式签名版）
echo ============================================
echo.

echo [1/5] 检查环境...
if not exist "D:/Tools/JDK/jdk-21.0.13.1/bin/java.exe" (
  echo 未找到 JDK 21：D:/Tools/JDK/jdk-21.0.13.1
  echo Capacitor Filesystem 插件要求 JDK 21，请确认路径。
  pause
  exit /b
)
if not exist "D:/Tools/Android/SDK/platforms/android-35" (
  echo 未找到 Android SDK platform 35。
  pause
  exit /b
)
if not exist "E:/AI_Agent/signing/shadowreader.jks" (
  echo 未找到正式签名密钥：E:/AI_Agent/signing/shadowreader.jks
  echo 正式版需要该密钥；如仅测试可手动编译 debug 版。
  pause
  exit /b
)
if not exist "%~dp0android\signing.properties" (
  echo 未找到签名配置：android\signing.properties
  pause
  exit /b
)
set JAVA_HOME=D:/Tools/JDK/jdk-21.0.13.1
set ANDROID_HOME=D:/Tools/Android/SDK
set ANDROID_SDK_ROOT=D:/Tools/Android/SDK
echo     JDK 21 / SDK 35 / 签名密钥 就绪

echo.
echo [2/5] 构建 App 网页资源（注入 Capacitor 插件）...
call node build-app.js
if errorlevel 1 (
  echo 构建网页资源失败。
  pause
  exit /b
)

echo.
echo [3/5] 同步 Capacitor 到原生工程...
call npx cap sync android
if errorlevel 1 (
  echo 同步失败。
  pause
  exit /b
)

echo.
echo [4/5] 编译正式签名 APK（首次较慢，需下载 Gradle 依赖）...
cd /d "%~dp0android"
call gradlew.bat assembleRelease --no-daemon
if errorlevel 1 (
  echo.
  echo 编译失败，请查看上方错误信息。
  pause
  exit /b
)

echo.
echo [5/5] 复制到 APP安装包 目录...
cd /d "%~dp0"
copy /Y "android\app\build\outputs\apk\release\app-release.apk" "APP安装包\逐句跟读-v1.10-release.apk" >nul
if errorlevel 1 (
  echo 复制失败，请检查 APP安装包 目录是否存在。
  pause
  exit /b
)

echo.
echo ============================================
echo   打包完成！正式签名版 APK：
echo   %~dp0APP安装包\逐句跟读-v1.10-release.apk
echo ============================================
echo.
echo 注意：正式版与 debug 版签名不同，不能覆盖安装，
echo 需先卸载旧版再安装；方案数据请提前用「导出方案包」备份。
pause
