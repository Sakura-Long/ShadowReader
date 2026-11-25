@echo off
cd /d "%~dp0"
title 逐句跟读 - 打包 APK
echo ============================================
echo   逐句跟读 - 打包 Android APK
echo ============================================
echo.

echo [1/4] 检查环境...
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
set JAVA_HOME=D:/Tools/JDK/jdk-21.0.13.1
set ANDROID_HOME=D:/Tools/Android/SDK
set ANDROID_SDK_ROOT=D:/Tools/Android/SDK
echo     JDK 21 / SDK 35 就绪

echo.
echo [2/4] 构建 App 网页资源（注入 Capacitor 插件）...
call node build-app.js
if errorlevel 1 (
  echo 构建网页资源失败。
  pause
  exit /b
)

echo.
echo [3/4] 同步 Capacitor 到原生工程...
call npx cap sync android
if errorlevel 1 (
  echo 同步失败。
  pause
  exit /b
)

echo.
echo [4/4] 编译 APK（首次较慢，需下载 Gradle 依赖）...
cd /d "%~dp0android"
call gradlew.bat assembleDebug --no-daemon
if errorlevel 1 (
  echo.
  echo 编译失败，请查看上方错误信息。
  pause
  exit /b
)

echo.
echo ============================================
echo   打包完成！
echo   APK 位置：
echo   %~dp0android/app/build/outputs/apk/debug/app-debug.apk
echo ============================================
echo.
echo 把这个 apk 拷到手机上直接安装即可。
echo 首次安装需允许「安装未知来源应用」。
pause