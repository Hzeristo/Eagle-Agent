# 前端初始交互边界（历史归档）

状态：Superseded by Slice 5（2026-11-28 已升级为无锁同源零信任网关 + 三栏全双工工作台，现行规范见 [daemon-architecture-design.md](./daemon-architecture-design.md) 与 [technical-route.md](./technical-route.md)）

## 延续至现行三栏工作台的基础前端不变量

1. **零重型 UI 框架与脱敏边界**：基于原生 Node `http` 与本地 `esbuild` 打包 ES 模块运行；浏览器永不接触 API Key、推理密文/签名或原始 `code_execution` 源码与报错堆栈，所有渲染均转义不可信 HTML 并过滤危险属性。
2. **编辑器与排版体验**：消息流与状态卡片共用本地打包的 Markdown + KaTeX DOM 渲染（兼容严格 CSP）；输入区支持 Tiptap WYSIWYG 行内格式、公式节点与中文输入法（IME `composition`）组词保护（组词期间不误触发发送、`Esc` 或格式清理）。
3. **阅读视口保护**：对话流采用独立滚动容器，仅在视口已贴近底部时自动跟随流式输出，避免阅读上文或划词复制时被强制抢回底部。
