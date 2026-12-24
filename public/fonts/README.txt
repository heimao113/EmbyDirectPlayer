字幕字体放在本目录,并在 fonts.json 里登记,例如:

{
  "fallback": "思源黑体",
  "fonts": [
    { "family": "思源黑体", "url": "/fonts/SourceHanSansSC-Regular.subset.woff2", "default": true }
  ]
}

说明:
- family 必须和 ASS 字幕 Style 行里的字体名一致,播放器会通过 CSS FontFace 注册;
- 一个字体文件内有多个字族名时,可写多条 family 指向同一文件;
- 当前播放器使用 woff2(浏览器原生支持),无需再提供 ttf;
- 体积较大的字体建议只保留实际用到的字族,减少首次加载时间。
