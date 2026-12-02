package com.shadowreader.app;

import android.Manifest;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    private static final int REQ_AUDIO = 1001;
    private static final int REQ_NOTIFICATION = 1002;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        // Capacitor 要求自定义插件在 super.onCreate 之前注册
        registerPlugin(ShadowPlaybackPlugin.class);
        super.onCreate(savedInstanceState);

        // 录音功能需要麦克风运行时权限（Android 6.0+）
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO)
                != PackageManager.PERMISSION_GRANTED) {
            ActivityCompat.requestPermissions(
                    this,
                    new String[]{Manifest.permission.RECORD_AUDIO},
                    REQ_AUDIO
            );
        }

        // 后台播放通知（Android 13+）；即使被拒绝，前台服务仍会在任务管理器中显示
        if (Build.VERSION.SDK_INT >= 33 &&
                ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
                        != PackageManager.PERMISSION_GRANTED) {
            ActivityCompat.requestPermissions(
                    this,
                    new String[]{Manifest.permission.POST_NOTIFICATIONS},
                    REQ_NOTIFICATION
            );
        }
    }

    @Override
    public void onPause() {
        // 先让网页 audio 静音，再由原生服务接手，避免后台出现两份声音。
        // 这一步不依赖 JS 定时器：WebView 一旦暂停，后续播放完全由 PlaybackService 负责。
        try {
            if (getBridge() != null && getBridge().getWebView() != null) {
                getBridge().getWebView().evaluateJavascript(
                        "if(window.ShadowPauseBackground)window.ShadowPauseBackground();" +
                        "var a=document.getElementById('audio');" +
                        "if(a&&!a.paused)a.pause();", null);
            }
        } catch (Exception ignored) { }

        PlaybackService.activateIfPrepared(this);
        super.onPause();
    }

    @Override
    public void onResume() {
        super.onResume();
        // 通知网页取回进度；visibilitychange 作为补充，这里主动派发一次保证同步。
        try {
            if (getBridge() != null && getBridge().getWebView() != null) {
                getBridge().getWebView().evaluateJavascript(
                        "window.dispatchEvent(new Event('shadowForeground'))", null);
            }
        } catch (Exception ignored) { }
        // 回到前台立即停止原生播放；网页会调用 restore() 取回进度继续播放。
        PlaybackService.deactivate(this);
    }
}
