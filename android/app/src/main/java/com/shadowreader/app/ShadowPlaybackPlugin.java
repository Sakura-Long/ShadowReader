package com.shadowreader.app;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONObject;

/**
 * 网页与原生后台播放服务之间的桥。
 * prepare() 只保存状态，不启动服务；服务由 Activity.onPause 原生激活，确保后台切换可靠。
 */
@CapacitorPlugin(name = "ShadowPlayback")
public class ShadowPlaybackPlugin extends Plugin {

    @PluginMethod
    public void prepare(PluginCall call) {
        try {
            String uri = call.getString("uri", "");
            JSArray arr = call.getArray("sentences", new JSArray());
            int n = arr.length();
            double[] starts = new double[n];
            double[] ends = new double[n];
            String[] texts = new String[n];
            for (int i = 0; i < n; i++) {
                JSONObject o = arr.getJSONObject(i);
                starts[i] = o.getDouble("start");
                ends[i] = o.getDouble("end");
                texts[i] = o.optString("text", "");
            }
            PlaybackService.prepare(
                    uri, starts, ends, texts,
                    call.getInt("index", -1),
                    call.getDouble("position", 0.0),
                    call.getBoolean("playing", false),
                    call.getBoolean("loop", false),
                    call.getBoolean("loopAll", false),
                    call.getDouble("gap", 0.0),
                    call.getDouble("rate", 1.0),
                    call.getString("title", "逐句跟读")
            );
            call.resolve();
        } catch (Exception e) {
            call.reject("prepare failed: " + e.getMessage());
        }
    }

    @PluginMethod
    public void setLoop(PluginCall call) {
        PlaybackService.setPreparedLoop(call.getBoolean("loop", false), call.getBoolean("loopAll", false));
        call.resolve();
    }

    @PluginMethod
    public void setPlaying(PluginCall call) {
        PlaybackService.setPreparedPlaying(call.getBoolean("playing", false));
        call.resolve();
    }

    /** 回到前台时取回最终状态，并停止原生服务。 */
    @PluginMethod
    public void restore(PluginCall call) {
        PlaybackService.Snapshot s = PlaybackService.snapshot();
        PlaybackService.deactivate(getContext());
        call.resolve(toJS(s));
    }

    @PluginMethod
    public void getState(PluginCall call) {
        call.resolve(toJS(PlaybackService.snapshot()));
    }

    private JSObject toJS(PlaybackService.Snapshot s) {
        JSObject o = new JSObject();
        o.put("playing", s.playing);
        o.put("loop", s.loop);
        o.put("loopAll", s.loopAll);
        o.put("index", s.index);
        o.put("position", s.position);
        o.put("rate", s.rate);
        o.put("title", s.title);
        o.put("text", s.text);
        return o;
    }
}
