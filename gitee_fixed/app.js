// Image View — 浏览器直连版（gitee_fixed）
// 核心改动：
// 1) API 请求由用户浏览器直接访问 https://ai.gitee.com/v1（该域名已支持 CORS），
//    不再经过 Cloudflare Pages Functions / Worker 代理，避免代理出口 IP 触发风控。
// 2) 图片 / 视频直接使用 file_url 展示与下载，不再经过 /dl 代理。
// 3) 下载优先用 fetch 读取为 Blob（可保留文件名）；若目标站不允许跨域读取，
//    自动回退为浏览器直连打开 / 下载。
// 4) 轮询增加瞬时错误重试，并对 Cloudflare 人机验证页面给出明确提示。

const API_BASE = "https://ai.gitee.com/v1";
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
const POLL_TIMEOUT_MS = 30 * 60 * 1000;
const POLL_INTERVAL_MS = 6000;

const $ = (id) => document.getElementById(id);

const Z_RESOLUTIONS = {
  "1:1 (2048x2048)": [2048, 2048],
  "1:1 (1024x1024)": [1024, 1024],
  "3:4 (768x1024)": [768, 1024],
  "4:3 (1024x768)": [1024, 768],
  "16:9 (1024x576)": [1024, 576],
  "9:16 (576x1024)": [576, 1024],
};

const EDIT_TASK_TYPES = ["id", "style", "pose", "layout", "color", "background"];

const WAN_RES_PRESETS = {
  "480p 横屏 / 832x480 (推荐 / Recommended)": [832, 480],
  "480p 竖屏 / 480x832": [480, 832],
  "720p 横屏 / 1280x720": [1280, 720],
  "720p 竖屏 / 720x1280": [720, 1280],
  "1024 方图 / 1024x1024": [1024, 1024],
  "2048 方图 / 2048x2048 (高成本 / Expensive)": [2048, 2048],
};

function nowTs() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function clampInt(v, lo, hi, defv) {
  const n = Number.parseInt(String(v), 10);
  if (Number.isFinite(n)) return Math.max(lo, Math.min(hi, n));
  return defv;
}

function clampFloat(v, lo, hi, defv) {
  const n = Number.parseFloat(String(v));
  if (Number.isFinite(n)) return Math.max(lo, Math.min(hi, n));
  return defv;
}

function setStatus(text, kind = "info") {
  const badge = $("statusBadge");
  if (!badge) return;

  badge.textContent = text;
  badge.style.borderColor =
    kind === "ok" ? "rgba(37,194,160,.7)" :
    kind === "err" ? "rgba(255,84,112,.75)" :
    "rgba(255,255,255,.10)";

  badge.style.background =
    kind === "ok" ? "rgba(37,194,160,.10)" :
    kind === "err" ? "rgba(255,84,112,.10)" :
    "rgba(255,255,255,.06)";
}

function waitingStatusText(label, tick, elapsedMs, extra = "") {
  const sec = Math.floor(elapsedMs / 1000);
  const extraText = extra ? ` • ${extra}` : "";
  return `${label} 轮询中... 已等待 ${sec}s • 第 ${tick} 次检查${extraText} • 正常等待，并非卡死`;
}

function getApiKey() {
  const key = $("apiKey").value.trim();
  if (!key) throw new Error("请输入 API Key / Please enter API Key");
  return key;
}

function rememberKeyMaybe() {
  const key = $("apiKey").value.trim();
  if ($("rememberKey").checked && key) {
    localStorage.setItem("moark_api_key", key);
  }
}

function loadRememberedKey() {
  const key = localStorage.getItem("moark_api_key") || "";
  if (key) {
    $("apiKey").value = key;
    $("rememberKey").checked = true;
  }
}

function clearRememberedKey() {
  localStorage.removeItem("moark_api_key");
  $("apiKey").value = "";
  $("rememberKey").checked = false;
}

function showPanel(model) {
  $("panelZ").style.display = model === "z-image" ? "block" : "none";
  $("panelEdit").style.display = model === "Edit-2511" ? "block" : "none";
  $("panelWan").style.display = model === "Wan2.2-I2V-A14B" ? "block" : "none";
  $("panelHunyuan").style.display = model === "HunyuanVideo-1.5" ? "block" : "none";
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

function guessFilename(url) {
  try {
    const path = new URL(url).pathname;
    const base = decodeURIComponent((path.split("/").pop() || "").trim());
    return base || `download-${nowTs()}`;
  } catch {
    return `download-${nowTs()}`;
  }
}

// file_url 有时可能是相对路径，统一补全为 ai.gitee.com 的绝对地址，避免误请求到本站。
function normalizeFileUrl(url) {
  if (!url) return url;
  if (/^(https?:|blob:|data:)/i.test(url)) return url;
  try {
    return new URL(url, "https://ai.gitee.com").toString();
  } catch {
    return url;
  }
}

// 探测 file_url 是否允许浏览器跨域读取。
// 使用最普通的 GET（不添加自定义请求头，避免额外预检），拿到响应头后立即取消 body。
async function probeCors(url) {
  if (!/^https?:/i.test(url)) return false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await fetch(url, {
      method: "GET",
      mode: "cors",
      credentials: "omit",
      cache: "no-store",
      // Range 属于 CORS 安全列表请求头，不会额外触发预检；只取 1 字节即可判断是否允许跨域读取。
      headers: { "Range": "bytes=0-0" },
      signal: controller.signal,
    });
    try { await res.body?.cancel(); } catch { /* ignore */ }
    return res.ok || res.status === 206;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

// 下载按钮：默认是浏览器直连链接；若 file_url 允许 CORS，则点击时用 Blob 下载以保留文件名。
function createDownloadButton(url, filename) {
  const a = document.createElement("a");
  a.className = "btn";
  a.textContent = "下载 / Download";
  a.href = url;
  a.target = "_blank";
  a.rel = "noopener";
  if (filename) a.download = filename;

  // blob: 是同源地址，浏览器原生 download 即可
  if (!/^https?:/i.test(url)) return a;

  probeCors(url).then((ok) => {
    if (!ok) {
      a.title = "浏览器直连下载；若只打开预览，请右键另存为或使用“复制链接”";
      return;
    }
    a.dataset.cors = "1";
    a.title = "浏览器直连下载（可保留文件名）";
  });

  a.addEventListener("click", async (e) => {
    if (a.dataset.cors !== "1") return; // 交给浏览器直连打开/下载
    e.preventDefault();
    if (a.dataset.busy === "1") return;

    a.dataset.busy = "1";
    const oldText = a.textContent;
    a.textContent = "下载中... / Downloading...";

    try {
      const res = await fetch(url, {
        method: "GET",
        mode: "cors",
        credentials: "omit",
        cache: "no-store",
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      downloadBlob(blob, filename || guessFilename(url));
    } catch {
      // CORS 可能在探测后失效，回退为浏览器直连（仍然不经过任何站点代理）
      const win = window.open(url, "_blank", "noopener,noreferrer");
      if (!win) location.assign(url);
    } finally {
      a.dataset.busy = "0";
      a.textContent = oldText;
    }
  });

  return a;
}

// 媒体元素直连失败时，给出可操作提示（不改变任务状态）。
function attachMediaErrorHint(el, url) {
  el.addEventListener("error", () => {
    el.title = `直连加载失败，请点击“打开 file_url”或“复制链接”重试：${url}`;
  }, { once: true });
}

function createCopyButton(url) {
  if (!/^https?:/i.test(url)) return null;

  const b = document.createElement("button");
  b.className = "btn";
  b.type = "button";
  b.textContent = "复制链接 / Copy URL";

  b.onclick = async () => {
    const done = () => {
      b.textContent = "已复制 / Copied";
      setTimeout(() => { b.textContent = "复制链接 / Copy URL"; }, 1500);
    };
    try {
      await navigator.clipboard.writeText(url);
      done();
    } catch {
      const ta = document.createElement("textarea");
      ta.value = url;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand("copy");
        done();
      } catch { /* ignore */ }
      ta.remove();
    }
  };

  return b;
}

function addOutputItem({ title, meta = "", element = null, rawJson = null, download = null, openUrl = null, note = "" }) {
  const out = $("output");
  if (!out) return null;

  const box = document.createElement("div");
  box.className = "item";

  const h = document.createElement("h3");
  h.textContent = title;
  box.appendChild(h);

  if (meta) {
    const m = document.createElement("div");
    m.className = "meta";
    m.textContent = meta;
    box.appendChild(m);
  }

  if (element) box.appendChild(element);

  if (note) {
    const n = document.createElement("div");
    n.className = "hint";
    n.textContent = note;
    box.appendChild(n);
  }

  if (rawJson) {
    const pre = document.createElement("pre");
    pre.textContent = JSON.stringify(rawJson, null, 2);
    box.appendChild(pre);

    const btns = document.createElement("div");
    btns.className = "row";
    const b = document.createElement("button");
    b.className = "btn";
    b.textContent = "下载 JSON / Download JSON";
    b.onclick = () => downloadBlob(new Blob([pre.textContent], { type: "application/json" }), `${title}_${nowTs()}.json`);
    btns.appendChild(b);
    box.appendChild(btns);
  }

  const row = document.createElement("div");
  row.className = "row";

  if (download) {
    row.appendChild(createDownloadButton(download.href, download.filename || ""));
    const copyBtn = createCopyButton(download.href);
    if (copyBtn) row.appendChild(copyBtn);
  }

  if (openUrl) {
    const b2 = document.createElement("a");
    b2.className = "btn";
    b2.textContent = "打开 file_url";
    b2.href = openUrl;
    b2.target = "_blank";
    b2.rel = "noopener";
    row.appendChild(b2);
  }

  if (row.childNodes.length) box.appendChild(row);

  out.prepend(box);
  return box;
}

function clearOutput() {
  $("output").innerHTML = "";
}

// 直接由浏览器访问 ai.gitee.com/v1，不再走 /api 代理。
async function apiFetch(path, { method = "GET", headers = {}, body = null, signal = null, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const url = `${API_BASE}/${String(path).replace(/^\/+/, "")}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const forwardAbort = () => controller.abort();

  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", forwardAbort, { once: true });
  }

  try {
    return await fetch(url, {
      method,
      headers,
      body,
      mode: "cors",
      credentials: "omit",
      cache: "no-store",
      redirect: "follow",
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", forwardAbort);
  }
}

async function readJsonSafely(res) {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return {
      _text: text.slice(0, 4000),
      _contentType: res.headers.get("content-type") || "",
      _status: res.status,
    };
  }
}

function isCloudflareChallenge(j) {
  let text = "";
  try {
    text = JSON.stringify(j).slice(0, 12000);
  } catch {
    text = String(j);
  }
  const contentType = String(j?._contentType || "");
  return /cloudflare|cf-chl|challenge-platform|just a moment|attention required|checking your browser/i.test(text) ||
    (/text\/html/i.test(contentType) && /cloudflare|cf/i.test(text));
}

function friendlyApiError(status, j) {
  if (isCloudflareChallenge(j)) {
    return "请求被 Cloudflare 人机验证拦截。请先在当前浏览器打开 https://ai.gitee.com 完成验证，然后回到本页重试；本站已改为浏览器直连，不再经过站点代理。";
  }
  if (status === 401) return "API Key 无效或已过期。";
  if (status === 403) return "无权限访问该接口（也可能是 Cloudflare 拦截）。";
  if (status === 404) return "接口不存在，请确认模型 / 路径。";
  if (status === 429) return "请求过于频繁，请稍后重试。";
  if (status >= 500) return "服务端错误，请稍后重试。";
  return "";
}

function reportApiFailure(title, res, j, extraMeta = "") {
  const hint = friendlyApiError(res.status, j);
  const meta = [`HTTP ${res.status}`, extraMeta, hint].filter(Boolean).join(" • ");
  addOutputItem({ title, meta, rawJson: j });
  return hint;
}

function describeNetworkError(err) {
  const msg = String(err?.message || err);
  if (err?.name === "AbortError" || /aborted|timeout/i.test(msg)) {
    return "请求超时 / Request timeout：浏览器直连 ai.gitee.com 超时，请检查网络后重试。";
  }
  if (/Failed to fetch|NetworkError|Load failed|Network request failed/i.test(msg)) {
    return `${msg} • 浏览器直连 ai.gitee.com 失败：请检查网络 / 代理 / VPN / 广告拦截插件，或先打开 https://ai.gitee.com 完成 Cloudflare 验证。`;
  }
  return msg;
}

// 直接读取远程文件为 Blob（仅用于 zip 打包，不经过任何代理）。
async function fetchDirectBlob(url) {
  const res = await fetch(url, {
    method: "GET",
    mode: "cors",
    credentials: "omit",
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`下载失败 / Download failed (${res.status}): ${url}`);
  return res.blob();
}

// Poll task status（带瞬时错误重试）
async function pollTask(taskId, apiKey, { timeoutMs = POLL_TIMEOUT_MS, intervalMs = POLL_INTERVAL_MS, onTick = null } = {}) {
  const start = Date.now();
  let tick = 0;
  let transientErrors = 0;

  while (Date.now() - start < timeoutMs) {
    tick++;
    const elapsedMs = Date.now() - start;

    if (onTick) {
      onTick({ tick, elapsedMs });
    }

    try {
      const res = await apiFetch(`task/${encodeURIComponent(taskId)}`, {
        method: "GET",
        headers: { "Authorization": `Bearer ${apiKey}` },
        timeoutMs: 45 * 1000,
      });
      const j = await readJsonSafely(res);

      if (!res.ok) {
        // 认证失败 / Cloudflare 验证：继续轮询也不会成功，直接结束
        if (res.status === 401 || res.status === 403 || isCloudflareChallenge(j)) {
          return {
            status: "failed",
            raw: j,
            httpStatus: res.status,
            hint: friendlyApiError(res.status, j),
          };
        }

        // 429 / 5xx：指数退避重试
        if (res.status === 429 || res.status >= 500) {
          transientErrors++;
          if (transientErrors >= 8) {
            return {
              status: "failed",
              raw: j,
              httpStatus: res.status,
              hint: friendlyApiError(res.status, j),
            };
          }
          await sleep(Math.min(intervalMs * (1 + transientErrors), 60000));
          continue;
        }

        return {
          status: "failed",
          raw: j,
          httpStatus: res.status,
          hint: friendlyApiError(res.status, j),
        };
      }

      transientErrors = 0;
      const st = j.status || "unknown";
      if (st === "success" || st === "failed" || st === "cancelled") {
        return { status: st, raw: j };
      }
    } catch (err) {
      transientErrors++;
      if (transientErrors >= 8) {
        return {
          status: "failed",
          raw: { status: "failed", message: `网络错误 / Network error: ${err?.message || err}` },
          hint: "浏览器直连轮询失败，请检查网络 / 代理后重试。",
        };
      }
    }

    await sleep(intervalMs);
  }

  return { status: "timeout", raw: { status: "timeout", message: "maximum wait time exceeded" } };
}

// -------- HunyuanVideo-1.5 (Text-to-Video) --------
async function runHunyuanVideo() {
  const apiKey = getApiKey();
  rememberKeyMaybe();

  const prompt = $("hyPrompt").value.trim();
  if (!prompt) throw new Error("请输入提示词 / Please input prompt");

  const negative_prompt = $("hyNeg").value.trim();

  const aspect_ratio = $("hyAspect").value;
  const num_inferenece_steps = clampInt($("hySteps").value, 1, 10, 10);
  const num_frames = clampInt($("hyFrames").value, 81, 241, 241);

  // seed must be positive integer
  const seedRaw = $("hySeed").value;
  const seed = Number.parseInt(String(seedRaw), 10);
  if (!Number.isFinite(seed) || seed <= 0) {
    throw new Error("seed 必须是正整数 / seed must be a positive integer");
  }

  const fps = clampInt($("hyFps").value, 1, 24, 24);
  const openAfter = $("hyOpenUrl").checked;

  // Compose payload (keep server field name: num_inferenece_steps)
  const payload = {
    prompt,
    model: "HunyuanVideo-1.5",
    aspect_ratio,
    negative_prompt,
    num_inferenece_steps,
    num_frames,
    seed,
    fps,
  };

  setStatus("HunyuanVideo 创建任务... / Creating task...");
  const res = await apiFetch("async/videos/generations", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  const j = await readJsonSafely(res);
  if (!res.ok) {
    setStatus("HunyuanVideo 失败 / Failed", "err");
    reportApiFailure("HunyuanVideo 创建任务失败 / Create task failed", res, j);
    return;
  }

  const taskId = j.task_id;
  if (!taskId) {
    setStatus("HunyuanVideo 失败 / Failed", "err");
    addOutputItem({
      title: "HunyuanVideo 未返回 task_id / Missing task_id",
      rawJson: j,
    });
    return;
  }

  addOutputItem({
    title: "HunyuanVideo 任务已创建 / Task created",
    meta: `task_id=${taskId} • aspect_ratio=${aspect_ratio} • frames=${num_frames} • fps=${fps} • steps=${num_inferenece_steps} • seed=${seed}`,
    rawJson: j,
  });

  setStatus("HunyuanVideo 任务已创建，开始轮询...");
  const result = await pollTask(taskId, apiKey, {
    intervalMs: 10 * 1000,
    timeoutMs: POLL_TIMEOUT_MS,
    onTick: (info) => {
      setStatus(waitingStatusText("HunyuanVideo", info.tick, info.elapsedMs));
    },
  });

  const st = result.status;
  const raw = result.raw || {};

  if (st !== "success") {
    setStatus(`HunyuanVideo ${st} / ${st}`, st === "failed" ? "err" : "info");
    addOutputItem({
      title: `HunyuanVideo 任务结束：${st} / Task ended: ${st}`,
      rawJson: raw,
      meta: [`task_id=${taskId}`, result.hint].filter(Boolean).join(" • "),
    });
    return;
  }

  // success
  const fileUrl = normalizeFileUrl(raw?.output?.file_url);
  const textRes = raw?.output?.text_result;

  if (fileUrl) {
    const video = document.createElement("video");
    video.src = fileUrl; // 浏览器直连，不经过 /dl
    attachMediaErrorHint(video, fileUrl);
    video.controls = true;
    video.playsInline = true;
    video.preload = "metadata";

    addOutputItem({
      title: "HunyuanVideo 输出 / Output",
      meta: `task_id=${taskId} • 浏览器直连 file_url`,
      element: video,
      rawJson: raw,
      download: { href: fileUrl, filename: `hunyuan-video-${nowTs()}.mp4` },
      openUrl: openAfter ? fileUrl : null,
    });

    setStatus("HunyuanVideo 成功 / Success", "ok");
  } else if (textRes) {
    addOutputItem({
      title: "HunyuanVideo 文本输出 / Text output",
      meta: `task_id=${taskId}`,
      rawJson: raw,
    });
    setStatus("HunyuanVideo 成功 / Success", "ok");
  } else {
    addOutputItem({
      title: "HunyuanVideo 成功但无输出 / Success but no output",
      meta: `task_id=${taskId}`,
      rawJson: raw,
    });
    setStatus("HunyuanVideo 成功 / Success", "ok");
  }
}

// -------- z-image --------
async function runZImage() {
  const apiKey = getApiKey();
  rememberKeyMaybe();

  const prompt = $("zPrompt").value.trim();
  if (!prompt) throw new Error("请输入提示词 / Please input prompt");

  const n = clampInt($("zN").value, 1, 4, 1);
  const [w, h] = Z_RESOLUTIONS[$("zRes").value];
  const size = `${w}x${h}`;

  setStatus("z-image 生成中... / Generating...");
  const payload = { prompt, model: "z-image-turbo", n, size };

  const res = await apiFetch("images/generations", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  const j = await readJsonSafely(res);
  if (!res.ok) {
    setStatus("z-image 失败 / Failed", "err");
    reportApiFailure("z-image 生成失败 / Failed", res, j);
    return;
  }

  // Expect OpenAI-like: { data: [ { url | b64_json } ] }
  const data = Array.isArray(j.data) ? j.data : [];
  if (!data.length) {
    addOutputItem({ title: "z-image 返回无数据 / Empty response", rawJson: j });
    setStatus("z-image 失败 / Failed", "err");
    return;
  }

  for (let i = 0; i < data.length; i++) {
    const item = data[i] || {};
    const filename = `z-image-${nowTs()}-${i + 1}.png`;
    let img = null;
    let downloadUrl = null;

    if (item.url) {
      // 直接展示远程图片，不先下载一遍
      const directUrl = normalizeFileUrl(item.url);
      img = document.createElement("img");
      img.src = directUrl;
      attachMediaErrorHint(img, directUrl);
      img.loading = "lazy";
      img.alt = `z-image ${i + 1}`;
      downloadUrl = directUrl;
    } else if (item.b64_json) {
      const byteChars = atob(item.b64_json);
      const bytes = new Uint8Array(byteChars.length);
      for (let k = 0; k < byteChars.length; k++) bytes[k] = byteChars.charCodeAt(k);
      const blob = new Blob([bytes], { type: "image/png" });
      const objUrl = URL.createObjectURL(blob);
      img = document.createElement("img");
      img.src = objUrl;
      img.alt = `z-image ${i + 1}`;
      downloadUrl = objUrl;
    } else {
      addOutputItem({ title: `z-image 第${i + 1}张无数据 / No image data`, rawJson: item });
      continue;
    }

    addOutputItem({
      title: `z-image 输出 #${i + 1}`,
      meta: `size=${size}, n=${n} • 浏览器直连`,
      element: img,
      download: { href: downloadUrl, filename },
      openUrl: /^https?:/i.test(downloadUrl) ? downloadUrl : null,
    });
  }

  setStatus("z-image 成功 / Success", "ok");
}

// -------- Edit-2511 --------
async function runEdit() {
  const apiKey = getApiKey();
  rememberKeyMaybe();

  const f1 = $("editImg1").files?.[0];
  const f2 = $("editImg2").files?.[0];
  const prompt = $("editPrompt").value.trim();
  if (!f1 || !f2 || !prompt) throw new Error("请上传2张图片并输入提示词 / Please provide 2 images and prompt");

  const taskTypes = Array.from(document.querySelectorAll("input[name='editTaskType']:checked")).map(x => x.value);
  if (!taskTypes.length) throw new Error("至少选择一个 task_types / Choose at least one task type");

  const steps = clampInt($("editSteps").value, 1, 50, 4);
  const guidance = clampFloat($("editGuidance").value, 0, 10, 1.0);

  const fd = new FormData();
  fd.append("prompt", prompt);
  fd.append("model", "Qwen-Image-Edit-2511");
  fd.append("num_inference_steps", String(steps));
  fd.append("guidance_scale", String(guidance));
  for (const t of taskTypes) fd.append("task_types", t);
  fd.append("image", f1, f1.name);
  fd.append("image", f2, f2.name);

  setStatus("Edit-2511 创建任务中... / Creating task...");
  const res = await apiFetch("async/images/edits", {
    method: "POST",
    headers: { "Authorization": `Bearer ${apiKey}` },
    body: fd,
  });

  const j = await readJsonSafely(res);
  if (!res.ok || !j.task_id) {
    setStatus("Edit-2511 创建失败 / Create failed", "err");
    reportApiFailure("Edit-2511 创建任务失败 / Create failed", res, j);
    return;
  }

  const taskId = j.task_id;
  setStatus(`Edit-2511 任务已创建，开始轮询... (${taskId.slice(0, 8)})`);

  const result = await pollTask(taskId, apiKey, {
    intervalMs: 6000,
    onTick: (info) => {
      setStatus(
        waitingStatusText(
          "Edit-2511",
          info.tick,
          info.elapsedMs,
          `task=${taskId.slice(0, 8)}`
        )
      );
    },
  });

  addOutputItem({
    title: `Edit-2511 任务结果 task=${taskId.slice(0, 8)}`,
    rawJson: result.raw,
    meta: result.hint || "",
  });

  if (result.status !== "success") {
    setStatus("Edit-2511 失败 / Failed", "err");
    return;
  }

  const fileUrl = normalizeFileUrl(result.raw?.output?.file_url);
  if (!fileUrl) throw new Error("success 但没有 file_url / no file_url");

  const img = document.createElement("img");
  img.src = fileUrl; // 浏览器直连
  attachMediaErrorHint(img, fileUrl);
  img.loading = "lazy";
  img.alt = "Edit-2511 output";

  addOutputItem({
    title: "Edit-2511 输出图片",
    meta: `task_id=${taskId} • 浏览器直连 file_url`,
    element: img,
    download: { href: fileUrl, filename: `edit-2511-${nowTs()}.png` },
    openUrl: $("editOpenUrl").checked ? fileUrl : null,
  });

  setStatus("Edit-2511 成功 / Success", "ok");
}

// -------- Wan2.2 I2V --------
function applyWanResolution() {
  const key = $("wanResPreset").value;
  const [w, h] = WAN_RES_PRESETS[key];
  $("wanW").value = String(w);
  $("wanH").value = String(h);
}

function applyWanPreset() {
  const p = $("wanPreset").value;
  let steps = 30;
  let guidance = 5.0;
  let fps = 24;

  if (p.includes("更清晰")) { steps = 60; guidance = 6.0; }
  else if (p.includes("更动感")) { steps = 40; guidance = 5.0; fps = 30; }
  else if (p.includes("更快")) { steps = 20; guidance = 4.0; }

  $("wanSteps").value = String(steps);
  $("wanGuidance").value = String(guidance);
  $("wanFps").value = String(fps);

  if ($("wanAutoFrames").checked) {
    $("wanFrames").value = String(Math.max(1, Math.min(300, fps * 5)));
  }
}

function buildWanFormData({
  imageFile, prompt, model, numInferenceSteps, numFrames, guidanceScale,
  width, height, negativePrompt, seed, watermark, promptExtend, useTypoField = false
}) {
  const fd = new FormData();
  fd.append("prompt", prompt);
  fd.append("model", model);
  fd.append("num_frames", String(numFrames));
  fd.append("guidance_scale", String(guidanceScale));
  fd.append("height", String(height));
  fd.append("width", String(width));
  if (negativePrompt?.trim()) fd.append("negative_prompt", negativePrompt.trim());
  if (seed !== null && seed !== undefined) fd.append("seed", String(seed));
  if (watermark !== null && watermark !== undefined) fd.append("watermark", watermark ? "true" : "false");
  if (promptExtend !== null && promptExtend !== undefined) fd.append("prompt_extend", promptExtend ? "true" : "false");
  fd.append(useTypoField ? "num_inferenece_steps" : "num_inference_steps", String(numInferenceSteps));
  fd.append("image", imageFile, imageFile.name);
  return fd;
}

async function createWanTask(apiKey, params) {
  // Try correct field name first
  let fd = buildWanFormData({ ...params, useTypoField: false });
  let res = await apiFetch("async/videos/image-to-video", {
    method: "POST",
    headers: { "Authorization": `Bearer ${apiKey}` },
    body: fd,
  });
  let j = await readJsonSafely(res);
  if (res.ok && j.task_id) return { ok: true, res, json: j, tried: "num_inference_steps" };

  // Fallback to typo
  fd = buildWanFormData({ ...params, useTypoField: true });
  res = await apiFetch("async/videos/image-to-video", {
    method: "POST",
    headers: { "Authorization": `Bearer ${apiKey}` },
    body: fd,
  });
  const j2 = await readJsonSafely(res);
  if (res.ok && j2.task_id) return { ok: true, res, json: j2, tried: "num_inferenece_steps" };

  return { ok: false, res, json: { _try1: j, _try2: j2 }, tried: "both" };
}

// Optional: zip segments via JSZip loaded dynamically when needed
function loadScriptOnce(src) {
  return new Promise((resolve, reject) => {
    const existing = document.querySelector(`script[src="${src}"]`);
    if (existing) {
      if (window.JSZip) return resolve();
      existing.addEventListener("load", () => resolve(), { once: true });
      existing.addEventListener("error", () => reject(new Error(`Failed to load ${src}`)), { once: true });
      return;
    }
    const script = document.createElement("script");
    script.src = src;
    script.crossOrigin = "anonymous";
    script.onload = () => resolve();
    script.onerror = () => reject(new Error(`Failed to load ${src}`));
    document.head.appendChild(script);
  });
}

async function ensureJsZip() {
  if (window.JSZip) return window.JSZip;

  const sources = [
    "https://cdn.jsdelivr.net/npm/jszip@3.10.1/dist/jszip.min.js",
    "https://unpkg.com/jszip@3.10.1/dist/jszip.min.js",
  ];
  let lastError = null;

  for (const src of sources) {
    try {
      await loadScriptOnce(src);
      if (window.JSZip) return window.JSZip;
    } catch (e) {
      lastError = e;
    }
  }

  throw new Error(`加载 JSZip 失败 / Failed to load JSZip${lastError ? `: ${lastError.message}` : ""}`);
}

async function zipAndDownloadMp4s(files, zipName) {
  const JSZip = await ensureJsZip();
  const zip = new JSZip();
  for (const f of files) {
    // 浏览器直连读取 file_url（若目标站不允许 CORS，会抛错并提示改用单段下载）
    const blob = await fetchDirectBlob(f.fileUrl);
    zip.file(f.name, blob);
  }
  const blob = await zip.generateAsync({ type: "blob" });
  downloadBlob(blob, zipName);
}

async function runWan() {
  const apiKey = getApiKey();
  rememberKeyMaybe();

  const img = $("wanImg").files?.[0];
  if (!img) throw new Error("请选择有效图片 / Please select a valid image");

  const prompt = $("wanPrompt").value.trim();
  if (!prompt) throw new Error("请输入提示词 / Please input prompt");

  const neg = $("wanNeg").value.trim();

  const width = clampInt($("wanW").value, 64, 2048, 832);
  const height = clampInt($("wanH").value, 64, 2048, 480);
  const steps = clampInt($("wanSteps").value, 1, 100, 30);
  const guidance = clampFloat($("wanGuidance").value, 0, 20, 5.0);

  const fps = clampInt($("wanFps").value, 1, 60, 24);
  const duration = clampFloat($("wanDuration").value, 0.5, 60, 5.0);

  let numFrames;
  if ($("wanAutoFrames").checked) {
    numFrames = Math.max(1, Math.min(300, fps * 5));
    $("wanFrames").value = String(numFrames);
  } else {
    numFrames = clampInt($("wanFrames").value, 1, 300, 30);
  }

  const seedVal = clampInt($("wanSeed").value, -1, 2147483647, -1);
  const seed = seedVal < 0 ? null : seedVal;

  const watermark = $("wanWatermark").checked;
  const promptExtend = $("wanPromptExtend").checked;

  // segment logic (same spirit as desktop): assume backend returns 5s per segment
  const segmentLen = 5.0;
  const segCount = Math.max(1, Math.ceil(duration / segmentLen));

  const segments = []; // {name, fileUrl, taskId}

  for (let i = 0; i < segCount; i++) {
    setStatus(`Wan2.2 分段 ${i + 1}/${segCount} 创建中... / Segment ${i + 1}/${segCount} creating...`);

    const create = await createWanTask(apiKey, {
      imageFile: img,
      prompt,
      model: "Wan2_2-I2V-A14B",
      numInferenceSteps: steps,
      numFrames,
      guidanceScale: guidance,
      width,
      height,
      negativePrompt: neg,
      seed,
      watermark,
      promptExtend,
    });

    if (!create.ok) {
      setStatus("Wan2.2 创建失败 / Create failed", "err");
      reportApiFailure(
        `Wan2.2 创建任务失败（分段 ${i + 1}）`,
        create.res,
        create.json,
        `tried=${create.tried}`
      );
      return;
    }

    const taskId = create.json.task_id;
    setStatus(`Wan2.2 分段 ${i + 1}/${segCount} 任务已创建，开始轮询... (${taskId.slice(0, 8)})`);

    const result = await pollTask(taskId, apiKey, {
      timeoutMs: 60 * 60 * 1000,
      intervalMs: 8000,
      onTick: (info) => {
        setStatus(
          waitingStatusText(
            `Wan2.2 分段 ${i + 1}/${segCount}`,
            info.tick,
            info.elapsedMs,
            `task=${taskId.slice(0, 8)}`
          )
        );
      },
    });

    addOutputItem({
      title: `Wan2.2 分段 ${i + 1} 任务结果`,
      rawJson: result.raw,
      meta: [`task_id=${taskId}`, result.hint].filter(Boolean).join(" • "),
    });

    if (result.status !== "success") {
      setStatus("Wan2.2 失败 / Failed", "err");
      return;
    }

    const fileUrl = normalizeFileUrl(result.raw?.output?.file_url);
    if (!fileUrl) throw new Error("success 但没有 file_url / no file_url");

    const name = `wan_seg${i + 1}_${nowTs()}.mp4`;
    segments.push({ name, fileUrl, taskId });

    // Show each segment playable + download, directly from file_url
    const video = document.createElement("video");
    video.controls = true;
    video.preload = "metadata";
    video.playsInline = true;
    video.src = fileUrl;
    attachMediaErrorHint(video, fileUrl);

    addOutputItem({
      title: `Wan2.2 输出视频（分段 ${i + 1}/${segCount}）`,
      meta: `width=${width}, height=${height}, frames=${numFrames}, steps=${steps}, guidance=${guidance} • 浏览器直连`,
      element: video,
      download: { href: fileUrl, filename: name },
      openUrl: $("wanOpenUrl").checked ? fileUrl : null,
    });
  }

  // Optional zip download
  if (segCount > 1 && $("wanZipSegments").checked) {
    try {
      setStatus("Wan2.2 打包 zip 中... / Zipping...");
      await zipAndDownloadMp4s(segments, `wan_segments_${nowTs()}.zip`);
      setStatus("Wan2.2 成功 / Success", "ok");
    } catch (e) {
      addOutputItem({
        title: "Wan2.2 zip 打包失败 / Zip failed",
        meta: `${e?.message || e}。仍可使用每个分段下方的“下载 / Download”按钮（浏览器直连）。`,
      });
      setStatus("Wan2.2 成功（但 zip 失败）/ Success (zip failed)", "ok");
    }
  } else {
    setStatus("Wan2.2 成功 / Success", "ok");
  }
}

// ---- init UI ----
function initUi() {
  // fill selects
  const zRes = $("zRes");
  for (const k of Object.keys(Z_RESOLUTIONS)) {
    const o = document.createElement("option");
    o.value = k; o.textContent = k;
    zRes.appendChild(o);
  }
  zRes.value = Object.keys(Z_RESOLUTIONS)[0];

  const wanRes = $("wanResPreset");
  for (const k of Object.keys(WAN_RES_PRESETS)) {
    const o = document.createElement("option");
    o.value = k; o.textContent = k;
    wanRes.appendChild(o);
  }
  wanRes.value = Object.keys(WAN_RES_PRESETS)[0];
  applyWanResolution();

  // task type checkboxes
  const box = $("editTaskTypes");
  for (const t of EDIT_TASK_TYPES) {
    const label = document.createElement("label");
    label.className = "chk";
    const input = document.createElement("input");
    input.type = "checkbox";
    input.name = "editTaskType";
    input.value = t;
    input.checked = (t === "id" || t === "style");
    label.appendChild(input);
    label.appendChild(document.createTextNode(" " + t));
    box.appendChild(label);
  }

  // model selection
  $("modelSel").addEventListener("change", (e) => showPanel(e.target.value));
  showPanel($("modelSel").value);

  // buttons
  $("btnZRun").onclick = async () => {
    try { await runZImage(); }
    catch (e) {
      setStatus("z-image 错误 / Error", "err");
      addOutputItem({ title: "z-image 错误 / Error", meta: describeNetworkError(e) });
    }
  };
  $("btnEditRun").onclick = async () => {
    try { await runEdit(); }
    catch (e) {
      setStatus("Edit-2511 错误 / Error", "err");
      addOutputItem({ title: "Edit-2511 错误 / Error", meta: describeNetworkError(e) });
    }
  };
  $("btnWanRun").onclick = async () => {
    try { await runWan(); }
    catch (e) {
      setStatus("Wan2.2 错误 / Error", "err");
      addOutputItem({ title: "Wan2.2 错误 / Error", meta: describeNetworkError(e) });
    }
  };

  $("btnHyRun").onclick = async () => {
    try { await runHunyuanVideo(); }
    catch (e) {
      setStatus("HunyuanVideo 错误 / Error", "err");
      addOutputItem({ title: "HunyuanVideo 错误 / Error", meta: describeNetworkError(e) });
    }
  };

  $("btnClearOutput").onclick = clearOutput;

  $("btnWanApplyPreset").onclick = applyWanPreset;
  $("wanResPreset").addEventListener("change", applyWanResolution);
  $("wanAutoFrames").addEventListener("change", () => {
    if ($("wanAutoFrames").checked) {
      const fps = clampInt($("wanFps").value, 1, 60, 24);
      $("wanFrames").value = String(Math.max(1, Math.min(300, fps * 5)));
    }
  });
  $("wanFps").addEventListener("change", () => {
    if ($("wanAutoFrames").checked) {
      const fps = clampInt($("wanFps").value, 1, 60, 24);
      $("wanFrames").value = String(Math.max(1, Math.min(300, fps * 5)));
    }
  });

  $("btnClearKey").onclick = clearRememberedKey;

  // 直连测试：不经过任何站点代理，直接请求 ai.gitee.com
  const testBtn = $("btnTestConn");
  if (testBtn) {
    testBtn.onclick = async () => {
      const key = $("apiKey").value.trim();
      setStatus("测试浏览器直连 ai.gitee.com...");

      try {
        const res = await apiFetch("models", {
          method: "GET",
          headers: key ? { "Authorization": `Bearer ${key}` } : {},
          timeoutMs: 30000,
        });
        const j = await readJsonSafely(res);

        if (res.status === 401) {
          setStatus("直连正常，但 API Key 无效 / Reachable, key invalid", "err");
          addOutputItem({
            title: "连接测试 / Connection test",
            meta: "浏览器可以直连 ai.gitee.com，但 API Key 无效或已过期。",
            rawJson: j,
          });
          return;
        }

        if (!res.ok) {
          const hint = friendlyApiError(res.status, j);
          setStatus(`连接失败 / Failed (${res.status})`, "err");
          addOutputItem({
            title: "连接测试失败 / Connection test failed",
            meta: [`HTTP ${res.status}`, hint].filter(Boolean).join(" • "),
            rawJson: j,
          });
          return;
        }

        const count = Array.isArray(j?.data) ? j.data.length : (Array.isArray(j) ? j.length : null);
        const countText = count != null
          ? (count > 0 ? ` • 模型数 ${count}` : " • 接口可达（当前 Key 返回空模型列表）")
          : "";
        setStatus("浏览器直连正常 / Direct connection OK", "ok");
        addOutputItem({
          title: "连接测试成功 / Connection OK",
          meta: `浏览器直连 ${API_BASE}${countText}`,
          rawJson: count != null ? { model_count: count } : j,
        });
      } catch (e) {
        setStatus("连接失败 / Failed", "err");
        addOutputItem({
          title: "连接测试失败 / Connection test failed",
          meta: describeNetworkError(e),
        });
      }
    };
  }

  loadRememberedKey();
}

window.addEventListener("DOMContentLoaded", () => {
  initUi();
  setStatus("准备就绪（浏览器直连）/ Ready (direct)");
});
