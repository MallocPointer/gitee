# Image View · 浏览器直连版（gitee_fixed）

这是原版 `gitee/` 的优化副本，**原始目录未做任何修改**。

核心目标：**API 请求与文件下载都由用户自己的浏览器直接连接 Gitee，不再经过站点代理**，避免 Cloudflare Worker 出口 IP 触发人机验证 / WAF 拦截。

---

## 一、改了什么

| 项目 | 原版 | 本版本 |
| --- | --- | --- |
| API 请求 | 浏览器 → `/api/*`（Pages Functions）→ `ai.gitee.com` | 浏览器 → `https://ai.gitee.com/v1/*`（直连） |
| 图片 / 视频展示 | 先通过 `/dl` 拉成 Blob 再展示 | 直接把 `file_url` 交给 `<img>` / `<video>`，边加载边播放 |
| 文件下载 | 必须经过 `/dl` 代理 | 浏览器直连 `file_url`；支持 CORS 时用 Blob 保留文件名，否则回退为浏览器原生下载 / 打开 |
| Cloudflare 风控 | Worker 出口 IP 容易触发验证 | 使用用户本机 IP 与真实浏览器网络指纹，通常不会再触发 |
| 轮询容错 | 单次失败即中断 | 429 / 5xx / 网络抖动自动退避重试；遇到验证页给出明确提示 |
| 连接诊断 | 无 | 新增「测试连接 / Test」按钮，直接检测浏览器到 `ai.gitee.com` 的连通性 |
| 下载链接 | 无 | 新增「复制链接 / Copy URL」，方便用下载器或新标签页直接保存 |

### 为什么可以去掉代理？

`ai.gitee.com` 已经支持 CORS（会按请求的 `Origin` 返回 `Access-Control-Allow-Origin`，并允许 `Authorization`、`Content-Type` 等请求头），因此浏览器可以安全地直接调用 `/v1/*`，不再需要同源代理。

实际验证结果（2026-11-13）：

- 浏览器直连 `GET https://ai.gitee.com/v1/models`：`200`（未带 Key 时返回 214 个模型；带 Key 时该接口可能返回空列表，不代表 Key 无效）；
- 浏览器直连 `POST /v1/images/generations`（z-image）：`200`，正常返回图片；
- 浏览器直连 `POST /v1/async/images/edits`（Edit-2511，multipart）：任务创建成功，轮询到 `success`；
- 真实 `file_url` 位于 `https://gitee-ai.su.bcebos.com/...`，`<img>` 可直接加载，CORS 允许读取；
- 点击「下载 / Download」成功保存为 `edit-2511-*.png`（864×1184，约 1.43 MB），未经过任何站点代理。

> 注意：如果未来 Gitee 调整 CORS 策略，直连 API 可能失效；届时需要重新评估。本版本不包含任何代理回退，以确保所有流量都走用户设备。

---

## 二、目录结构

```
gitee_fixed/
├── index.html     # 页面（新增直连提示、测试连接按钮）
├── app.js         # 全部网络逻辑改为浏览器直连
├── styles.css     # 样式（新增直连标识、按钮样式）
├── image.png      # 赞助收款码
└── README.md
```

**没有** `functions/` 和 `worker-proxy.js`：本版本不需要 Pages Functions，也不需要独立 Worker。把本目录直接作为静态站点部署即可。

---

## 三、Cloudflare Pages 部署

1. 把 `gitee_fixed` 目录内的文件上传到你的 Git 仓库，或直接拖拽上传到 Cloudflare Pages。
2. **Build command** 留空（或 `""`）。
3. **Output directory** 选择仓库根目录（`/`）。
4. 部署完成后访问 Pages 域名即可。

> 你之前已经给站点关闭了 Cloudflare 全部保护，这不会影响本版本；本版本的关键是**请求不再从 Cloudflare Worker 发出**，而是从访问者的浏览器发出。

### 本地调试

```bash
# 任选一种静态服务器
python -m http.server 8080
# 或
npx serve .
```

然后打开 `http://localhost:8080`。

---

## 四、使用说明

1. 打开网页，输入 **API Key**。
2. 建议先点 **「测试连接 / Test」**：
   - 显示「浏览器直连正常」：说明当前网络可以直连 `ai.gitee.com`。
   - 显示「请求被 Cloudflare 人机验证拦截」：先在当前浏览器打开 <https://ai.gitee.com>，完成验证后再回来重试。
   - 显示网络错误：检查代理 / VPN / 广告拦截插件是否拦截了 `ai.gitee.com`。
3. 选择模型、填参数、执行。
4. 结果区：
   - 图片 / 视频直接由浏览器从 `file_url` 加载。
   - 「下载 / Download」优先用 Blob 保存并保留文件名；若目标站不允许跨域读取，会自动回退为浏览器直连打开 / 下载。
   - 「复制链接 / Copy URL」可把 `file_url` 复制到下载器或新标签页。
   - 多段视频的 zip 打包需要浏览器能跨域读取每个 `file_url`；若失败，使用每个分段单独的下载按钮即可。

---

## 五、常见问题

### 1) 仍然看到 Cloudflare 验证页？

按顺序检查：

1. 在当前浏览器直接打开 <https://ai.gitee.com>，完成可能出现的验证。
2. 如果使用严格的隐私插件 / 无痕模式，尝试关闭后再试（Cloudflare 验证可能需要 Cookie）。
3. 暂时关闭广告拦截 / 隐私插件，或把本站加入白名单。
4. 如果使用代理 / VPN，尝试切换节点；部分机房 IP 也会被风控。
5. 打开开发者工具 → Network，确认请求地址是 `https://ai.gitee.com/v1/...`，而不是本站的 `/api/...` 或 `/dl?...`。

### 2) 下载按钮点开后只是在新标签页播放，没有直接保存？

说明 `file_url` 所在域不允许浏览器跨域读取（CORS）。这是浏览器的安全限制，不是站点代理问题。可以：

- 在打开的新标签页中右键「另存为」；
- 或点「复制链接 / Copy URL」，粘贴到浏览器地址栏 / 下载器；
- 图片也可以右键「图片另存为」。

### 3) 视频加载很慢？

本版本使用 `preload="metadata"`，只预加载元数据；播放时按需缓冲，不会像原版那样先完整下载一遍再展示。若仍然慢，通常是 `file_url` 所在 CDN 的速度问题。

### 4) 为什么不再提供 `/api` 和 `/dl`？

这两个路径是原版为绕过 CORS 和跨域下载而设计的代理。本版本刻意移除，确保：

- 所有 Gitee 请求都从用户设备发出；
- 不消耗 Cloudflare Worker 请求额度；
- 不会因为 Worker 出口 IP 被 Cloudflare 风控。

---

## 六、回滚

原始代码完整保留在 `../gitee/`，未做任何修改。需要回滚时直接部署原目录即可。
