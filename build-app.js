// 构建 App 用的 www 目录：
//  1) 用 esbuild 把 app-entry.js 打包成 www/capacitor-bundle.js
//  2) 把根目录 index.html 复制成 www/index.html，并在 </head> 前注入 bundle 引用
// 桌面版仍使用根目录 index.html（不加载 bundle，走 server.py 的 API）。
const fs = require('fs');
const path = require('path');
const esbuild = require('esbuild');

const BASE = __dirname;
const WWW = path.join(BASE, 'www');

async function main() {
  fs.mkdirSync(WWW, { recursive: true });

  // 1) 打包 Capacitor 插件注册代码（IIFE，浏览器全局可直接用）
  await esbuild.build({
    entryPoints: [path.join(BASE, 'app-entry.js')],
    bundle: true,
    format: 'iife',
    target: 'es2018',
    outfile: path.join(WWW, 'capacitor-bundle.js'),
    minify: true,
    logLevel: 'info',
  });
  console.log('✓ capacitor-bundle.js 已生成');

  // 2) 复制 index.html 并注入 bundle 引用
  let html = fs.readFileSync(path.join(BASE, 'index.html'), 'utf8');
  const tag = '  <script src="capacitor-bundle.js"></script>\n';
  // 防重复注入
  if (!html.includes('capacitor-bundle.js')) {
    if (html.includes('</head>')) {
      html = html.replace('</head>', tag + '</head>');
    } else {
      html = tag + html;
    }
  }
  fs.writeFileSync(path.join(WWW, 'index.html'), html, 'utf8');
  console.log('✓ www/index.html 已生成（注入 capacitor-bundle.js）');

  const size = fs.statSync(path.join(WWW, 'capacitor-bundle.js')).size;
  console.log(`完成。bundle 大小 ${(size / 1024).toFixed(0)} KB`);
}

main().catch(e => { console.error(e); process.exit(1); });
