// Capacitor App 入口：注册 Filesystem / StatusBar 插件到全局 Capacitor 对象。
// 桌面 Web 版不加载此文件，走 server.py 的 HTTP API。
import { Capacitor, registerPlugin } from '@capacitor/core';
import { Directory, Encoding } from '@capacitor/filesystem';

// 显式注册（原生平台由 native bridge 提供实现；web 实现在本 App 内不会用到）
const Filesystem = registerPlugin('Filesystem');
const StatusBarPlugin = registerPlugin('StatusBar');
// 自定义原生插件：切后台时由前台服务接手播放，回前台后交还网页
const ShadowPlayback = registerPlugin('ShadowPlayback');

// native bridge 注入的 window.Capacitor 与这里的 Capacitor 指向同一全局对象；
// registerPlugin 会把 proxy 写入 cap.Plugins['Filesystem']，供 index.html 的 Store 调用。
window.Capacitor = Capacitor;
window.Capacitor.Plugins = window.Capacitor.Plugins || {};
window.Capacitor.Plugins.Filesystem = Filesystem;
window.Capacitor.Plugins.StatusBar = StatusBarPlugin;
window.ShadowFS = { Directory, Encoding };
// 状态栏控制入口：index.html 的 applyAppearance() 会调用它同步顶部配色
window.ShadowStatusBar = StatusBarPlugin;
window.ShadowPlayback = ShadowPlayback;

// 尽早让 WebView 不与状态栏重叠（原生主题已退出 edge-to-edge 强制，此处才生效）
if (Capacitor.isNativePlatform()) {
  StatusBarPlugin.setOverlaysWebView({ overlay: false }).catch(() => {});
}
