package com.shadowreader.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.media.MediaMetadata;
import android.media.MediaPlayer;
import android.media.PlaybackParams;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.util.Log;

import androidx.core.app.NotificationCompat;

/**
 * 后台跟读播放服务。
 *
 * 设计要点：App 进入后台时 WebView 的 JS 会被系统节流/暂停，因此播放不能依赖网页定时器。
 * 网页在播放时通过 ShadowPlayback 插件把「音频 URI + 句子边界 + 循环设置」写入本类的静态状态；
 * Activity.onPause 再由原生直接激活前台服务，原生 MediaPlayer 接手播放、循环与切句。
 * 回到前台时服务停止，网页调用 restore() 取回最终进度，继续用 <audio> 播放。
 */
public class PlaybackService extends Service {
    private static final String TAG = "ShadowPlayback";
    private static final String CHANNEL_ID = "shadow_playback";
    private static final int NOTIFICATION_ID = 20261202;
    private static final long TICK_MS = 100;          // 兜底轮询，主判定靠精确定时器
    private static final long BOUNDARY_LEAD_MS = 40;  // 句尾前提前量，抵消解码与调度延迟

    public static final String ACTION_ACTIVATE = "com.shadowreader.app.PLAYBACK_ACTIVATE";
    public static final String ACTION_DEACTIVATE = "com.shadowreader.app.PLAYBACK_DEACTIVATE";
    public static final String ACTION_PLAY_PAUSE = "com.shadowreader.app.PLAYBACK_PLAY_PAUSE";
    public static final String ACTION_NEXT = "com.shadowreader.app.PLAYBACK_NEXT";
    public static final String ACTION_PREV = "com.shadowreader.app.PLAYBACK_PREVIOUS";

    /** 供插件与 Activity 读取的状态快照（秒）。 */
    public static class Snapshot {
        public boolean playing;
        public boolean loop;
        public boolean loopAll;
        public int index;
        public double position;
        public double rate;
        public String title;
        public String text;
    }

    // ---- 网页提交的「待接管」状态，静态保存，跨 Activity onPause/onResume ----
    private static boolean prepared = false;
    private static boolean prefPlaying = false;
    private static boolean prefLoop = false;
    private static boolean prefLoopAll = false;
    private static double prefGapMs = 0;
    private static double prefRate = 1;
    private static String prefUri = "";
    private static String prefTitle = "逐句跟读";
    private static double[] prefStarts = new double[0];
    private static double[] prefEnds = new double[0];
    private static String[] prefTexts = new String[0];
    private static int prefIndex = -1;
    private static double prefPosition = 0;

    private static PlaybackService instance;

    public static synchronized void prepare(String uri, double[] starts, double[] ends, String[] texts,
                                            int index, double position, boolean playing, boolean loop,
                                            boolean loopAll, double gapMs, double rate, String title) {
        prefUri = uri == null ? "" : uri;
        prefStarts = starts == null ? new double[0] : starts;
        prefEnds = ends == null ? new double[0] : ends;
        prefTexts = texts == null ? new String[0] : texts;
        prefIndex = index;
        prefPosition = position;
        prefPlaying = playing;
        prefLoop = loop;
        prefLoopAll = loopAll;
        prefGapMs = gapMs;
        prefRate = rate > 0 ? rate : 1;
        prefTitle = title == null || title.isEmpty() ? "逐句跟读" : title;
        prepared = true;

        if (instance != null && instance.active) {
            // 前台网页仍在播放时，仅在通知/锁屏展示最新句子信息，不抢占播放
            instance.loop = prefLoop;
            instance.loopAll = prefLoopAll;
            instance.title = prefTitle;
            instance.syncStaticArrays();
            instance.updateNotification();
            instance.updateSession();
        }
    }

    public static synchronized void setPreparedPlaying(boolean playing) {
        prefPlaying = playing;
        if (instance != null && instance.active) {
            if (playing) instance.play(); else instance.pause();
        }
    }

    public static synchronized void setPreparedLoop(boolean loop, boolean loopAll) {
        prefLoop = loop;
        prefLoopAll = loopAll;
        if (instance != null && instance.active) {
            instance.loop = loop;
            instance.loopAll = loopAll;
            instance.cancelBoundary();
            instance.scheduleBoundary();
            instance.updateNotification();
        }
    }

    /** App 进入后台：从静态状态激活前台服务。必须由原生生命周期调用，不依赖 WebView JS。 */
    public static synchronized void activateIfPrepared(Context context) {
        if (!prepared || !prefPlaying || prefStarts.length == 0 || prefUri.isEmpty()) return;
        Intent intent = new Intent(context, PlaybackService.class).setAction(ACTION_ACTIVATE);
        try {
            context.startForegroundService(intent);
        } catch (Exception e) {
            // 部分定制 ROM 对后台启动 FGS 有限制，降级为普通 startService
            try { context.startService(intent); } catch (Exception ignored) { }
        }
    }

    /** App 回到前台：停止服务但保留静态状态，供网页 restore() 取回进度。 */
    public static synchronized void deactivate(Context context) {
        Intent intent = new Intent(context, PlaybackService.class).setAction(ACTION_DEACTIVATE);
        try { context.startService(intent); } catch (Exception ignored) { }
    }

    public static synchronized Snapshot snapshot() {
        Snapshot s = new Snapshot();
        if (instance != null && instance.active) {
            s.playing = instance.playing;
            s.loop = instance.loop;
            s.loopAll = instance.loopAll;
            s.index = instance.index;
            s.position = instance.player != null ? instance.player.getCurrentPosition() / 1000.0 : prefPosition;
            s.rate = instance.rate;
            s.title = instance.title;
            s.text = instance.currentText();
            return s;
        }
        s.playing = prefPlaying;
        s.loop = prefLoop;
        s.loopAll = prefLoopAll;
        s.index = prefIndex;
        s.position = prefPosition;
        s.rate = prefRate;
        s.title = prefTitle;
        s.text = prefIndex >= 0 && prefIndex < prefTexts.length ? prefTexts[prefIndex] : "";
        return s;
    }

    // ---- 服务运行时状态 ----
    private MediaPlayer player;
    private MediaSession session;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private Runnable ticker;
    private Runnable boundaryTask;
    private Runnable gapResumeTask;
    private boolean active = false;
    private boolean playing = false;
    private boolean loop = false;
    private boolean loopAll = false;
    private int index = -1;
    private double gapMs = 0;
    private double rate = 1;
    private String title = "逐句跟读";
    private double[] starts = new double[0];
    private double[] ends = new double[0];
    private String[] texts = new String[0];

    @Override
    public void onCreate() {
        super.onCreate();
        createChannel();
        session = new MediaSession(this, "ShadowReaderPlayback");
        session.setFlags(MediaSession.FLAG_HANDLES_MEDIA_BUTTONS | MediaSession.FLAG_HANDLES_TRANSPORT_CONTROLS);
        session.setCallback(sessionCallback);
        session.setActive(true);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null) return START_NOT_STICKY;
        String action = intent.getAction();

        if (ACTION_ACTIVATE.equals(action)) {
            if (!active) activate();
        } else if (ACTION_DEACTIVATE.equals(action)) {
            saveRuntimeToPrefs();
            stopSelf();
        } else if (active) {
            if (ACTION_PLAY_PAUSE.equals(action)) {
                if (playing) pause(); else play();
            } else if (ACTION_NEXT.equals(action)) {
                next();
            } else if (ACTION_PREV.equals(action)) {
                previous();
            }
        }
        return START_NOT_STICKY;
    }

    @Override
    public void onDestroy() {
        active = false;
        if (ticker != null) handler.removeCallbacks(ticker);
        cancelBoundary();
        if (player != null) {
            try { if (player.isPlaying()) player.stop(); } catch (Exception ignored) { }
            player.release();
            player = null;
        }
        if (session != null) {
            session.setActive(false);
            session.release();
            session = null;
        }
        instance = null;
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) { return null; }

    private void activate() {
        try {
            syncStaticArrays();
            index = Math.max(-1, Math.min(prefIndex, starts.length - 1));
            loop = prefLoop;
            loopAll = prefLoopAll;
            gapMs = prefGapMs;
            rate = prefRate > 0 ? prefRate : 1;
            title = prefTitle;

            player = new MediaPlayer();
            player.setDataSource(getApplicationContext(), Uri.parse(prefUri));
            player.prepare();
            player.setPlaybackParams(new PlaybackParams().setSpeed((float) rate));
            if (index >= 0 && prefPosition > 0) {
                int seek = (int) (prefPosition * 1000);
                if (seek < player.getDuration()) player.seekTo(seek);
            }
            player.start();
            playing = true;
            active = true;
            instance = this;

            startForeground(NOTIFICATION_ID, buildNotification());
            updateSession();
            startTicker();
            scheduleBoundary();
        } catch (Exception e) {
            Log.e(TAG, "activate failed: " + e.getMessage());
            saveRuntimeToPrefs();
            stopSelf();
        }
    }

    private void syncStaticArrays() {
        starts = prefStarts;
        ends = prefEnds;
        texts = prefTexts;
    }

    private void startTicker() {
        ticker = new Runnable() {
            @Override
            public void run() {
                if (!active || player == null) return;
                try {
                    if (playing && index >= 0 && index < ends.length) {
                        int pos = player.getCurrentPosition();
                        // 主判定由精确边界定时器完成；这里只在定时器被系统延迟时兜底
                        if (pos >= (int) (ends[index] * 1000) + 100) onBoundary();
                        saveRuntimeToPrefs();
                        updateSessionState();
                    }
                } catch (Exception e) {
                    Log.w(TAG, "tick: " + e.getMessage());
                }
                handler.postDelayed(this, TICK_MS);
            }
        };
        handler.postDelayed(ticker, TICK_MS);
    }

    private void cancelBoundary() {
        if (boundaryTask != null) { handler.removeCallbacks(boundaryTask); boundaryTask = null; }
        if (gapResumeTask != null) { handler.removeCallbacks(gapResumeTask); gapResumeTask = null; }
    }

    /** 按当前句剩余媒体时间精确排定句尾事件；倍速会改变真实剩余时长。 */
    private void scheduleBoundary() {
        cancelBoundary();
        if (!active || player == null || !playing || index < 0 || index >= ends.length) return;
        long remainMs = (long) ((ends[index] * 1000 - player.getCurrentPosition()) / rate);
        if (remainMs <= 0) return;
        boundaryTask = new Runnable() {
            @Override public void run() {
                boundaryTask = null;
                onBoundary();
            }
        };
        handler.postDelayed(boundaryTask, Math.max(0, remainMs - BOUNDARY_LEAD_MS));
    }

    /** 句尾到达：立刻 pause + seek 回句首，杜绝越界读到下一句；静音等 gap 后再续播。 */
    private void onBoundary() {
        if (!active || player == null || !playing || index < 0 || index >= ends.length) return;
        final int target = index;
        if (loop) {
            playing = false;
            player.pause();
            try { player.seekTo((int) (starts[target] * 1000)); } catch (Exception ignored) { }
            saveRuntimeToPrefs();
            updateNotification();
            updateSession();
            gapResumeTask = new Runnable() {
                @Override public void run() {
                    gapResumeTask = null;
                    if (!active || player == null || target != index) return;
                    try {
                        player.setPlaybackParams(new PlaybackParams().setSpeed((float) rate));
                        player.start();
                        playing = true;
                        saveRuntimeToPrefs();
                        updateNotification();
                        updateSession();
                        scheduleBoundary();
                    } catch (Exception ignored) { }
                }
            };
            handler.postDelayed(gapResumeTask, (long) gapMs);
        } else {
            index++;
            // 整篇循环：最后一句播完回到第 1 句；否则像原来一样停在末尾
            if (index >= starts.length && loopAll && starts.length > 0) index = 0;
            if (index < starts.length) {
                try {
                    player.seekTo((int) (starts[index] * 1000));
                    player.setPlaybackParams(new PlaybackParams().setSpeed((float) rate));
                    player.start();
                } catch (Exception ignored) { }
            } else {
                playing = false;
                try { player.pause(); } catch (Exception ignored) { }
            }
            saveRuntimeToPrefs();
            updateNotification();
            updateSession();
            scheduleBoundary();
        }
    }

    private String currentText() {
        if (index >= 0 && index < texts.length && texts[index] != null) return texts[index];
        return "";
    }

    private void play() {
        if (player == null) return;
        cancelBoundary();
        try {
            if (player.getCurrentPosition() >= player.getDuration() - 100 && index >= 0 && index < starts.length) {
                player.seekTo((int) (starts[index] * 1000));
            }
            player.setPlaybackParams(new PlaybackParams().setSpeed((float) rate));
            player.start();
            playing = true;
            saveRuntimeToPrefs();
            updateNotification();
            updateSession();
            scheduleBoundary();
        } catch (Exception e) { Log.w(TAG, "play: " + e.getMessage()); }
    }

    private void pause() {
        if (player == null) return;
        cancelBoundary();
        try { if (player.isPlaying()) player.pause(); } catch (Exception ignored) { }
        playing = false;
        saveRuntimeToPrefs();
        updateNotification();
        updateSession();
    }

    private void next() {
        if (player == null || starts.length == 0) return;
        cancelBoundary();
        index = Math.min(starts.length - 1, index + 1);
        try { player.seekTo((int) (starts[index] * 1000)); } catch (Exception ignored) { }
        playing = true;
        try { player.start(); } catch (Exception ignored) { }
        saveRuntimeToPrefs();
        updateNotification();
        updateSession();
        scheduleBoundary();
    }

    private void previous() {
        if (player == null || starts.length == 0) return;
        cancelBoundary();
        index = Math.max(0, index - 1);
        try { player.seekTo((int) (starts[index] * 1000)); } catch (Exception ignored) { }
        playing = true;
        try { player.start(); } catch (Exception ignored) { }
        saveRuntimeToPrefs();
        updateNotification();
        updateSession();
        scheduleBoundary();
    }

    private void saveRuntimeToPrefs() {
        prefIndex = index;
        prefPosition = player != null ? player.getCurrentPosition() / 1000.0 : prefPosition;
        prefPlaying = playing;
        prefLoop = loop;
        prefLoopAll = loopAll;
        prefRate = rate;
        prefTitle = title;
    }

    private void createChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel = new NotificationChannel(
                    CHANNEL_ID, "跟读后台播放", NotificationManager.IMPORTANCE_LOW);
            channel.setDescription("锁屏和通知栏控制逐句跟读播放");
            NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            if (nm != null) nm.createNotificationChannel(channel);
        }
    }

    private PendingIntent serviceIntent(String action, int requestCode) {
        Intent intent = new Intent(this, PlaybackService.class).setAction(action);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) flags |= PendingIntent.FLAG_IMMUTABLE;
        return PendingIntent.getService(this, requestCode, intent, flags);
    }

    private Notification buildNotification() {
        Intent open = new Intent(this, MainActivity.class);
        open.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) flags |= PendingIntent.FLAG_IMMUTABLE;
        PendingIntent contentIntent = PendingIntent.getActivity(this, 0, open, flags);

        String text = currentText();
        if (text.length() > 120) text = text.substring(0, 117) + "...";
        NotificationCompat.Builder b = new NotificationCompat.Builder(this, CHANNEL_ID)
                .setSmallIcon(android.R.drawable.ic_media_play)
                .setContentTitle(title)
                .setContentText(text.isEmpty() ? "正在后台跟读播放" : text)
                .setStyle(new NotificationCompat.BigTextStyle().bigText(text))
                .setContentIntent(contentIntent)
                .setOnlyAlertOnce(true)
                .setOngoing(playing);
        b.addAction(android.R.drawable.ic_media_previous, "上一句", serviceIntent(ACTION_PREV, 1));
        b.addAction(playing ? android.R.drawable.ic_media_pause : android.R.drawable.ic_media_play,
                playing ? "暂停" : "播放", serviceIntent(ACTION_PLAY_PAUSE, 2));
        b.addAction(android.R.drawable.ic_media_next, "下一句", serviceIntent(ACTION_NEXT, 3));
        return b.build();
    }

    private void updateNotification() {
        if (!active) return;
        try { NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
              if (nm != null) nm.notify(NOTIFICATION_ID, buildNotification()); } catch (Exception ignored) { }
    }

    private void updateSession() {
        if (session == null) return;
        try {
            session.setMetadata(new MediaMetadata.Builder()
                    .putString(MediaMetadata.METADATA_KEY_TITLE, title)
                    .putString(MediaMetadata.METADATA_KEY_ARTIST, currentText())
                    .build());
        } catch (Exception ignored) { }
        updateSessionState();
    }

    private void updateSessionState() {
        if (session == null || player == null) return;
        long actions = PlaybackState.ACTION_PLAY | PlaybackState.ACTION_PAUSE
                | PlaybackState.ACTION_SKIP_TO_NEXT | PlaybackState.ACTION_SKIP_TO_PREVIOUS;
        try {
            session.setPlaybackState(new PlaybackState.Builder()
                    .setState(playing ? PlaybackState.STATE_PLAYING : PlaybackState.STATE_PAUSED,
                            player.getCurrentPosition(), (float) rate)
                    .setActions(actions)
                    .build());
        } catch (Exception ignored) { }
    }

    private final MediaSession.Callback sessionCallback = new MediaSession.Callback() {
        @Override public void onPlay() { play(); }
        @Override public void onPause() { pause(); }
        @Override public void onSkipToNext() { next(); }
        @Override public void onSkipToPrevious() { previous(); }
    };
}
