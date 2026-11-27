# OpenHongguo Web

基于 [`openhongguo`](https://github.com/beilunyang/openhongguo) Go SDK 构建的红果短剧独立网页版（**Go 后端 + Vue 3 前端**），支持桌面端与移动端响应式观剧。

> **免责声明**：本项目仅供个人学习与技术研究之用，严禁用于任何商业用途或大规模数据采集。接口与视频内容的版权归原权利人所有。

---

## 核心特性

* **免扫码、免登录**：后端自动注册并维护匿名设备，遇限流自动换机，无需账号凭据。
* **纯前端直连 CDN 解密播放（零服务器视频带宽 & 零后端 FFmpeg 压力）**：
  * 后端仅作为超轻量 JSON API 网关（单次请求仅几 KB）；
  * 浏览器直接按 GOP `Range` 请求上游 CDN，使用原生 **WebCrypto `AES-CTR`**（纯 HTTP 环境下自动切换内置纯 JS AES-128-CTR）本地解密 `cenc-aes-ctr` 加密流并组装 fMP4 喂入 **MSE（`MediaSource`）**；
  * 仅在不兼容浏览器、音画分离长片电影或单集 MP4 下载时静默降级至后端流式代理。
* **纯前端 Web Worker 解码 HEIC 封面**：
  * 独立双 Worker 池集成 `libheif-js` WASM，浏览器直连图片 CDN 本地将 `.heic` 解码为 JPEG `blob:` URL 并做 LRU 缓存，不阻塞主线程、不消耗服务器图片带宽。
* **类抖音 / 影院级播放器体验**：
  * **双 `<video>` 乒乓槽位无缝连播**：播放当前集时后台静默预缓冲下一集，切集零黑屏转圈；
  * **容器级全屏 & 网页全屏**：全屏状态下切上一集 / 下一集、自动连播、打开右侧「选集」抽屉与滚动弹幕**均不退出全屏**；
  * **滚轮刷剧 & 移动端手势**：视频画面内滚轮向下/向上切换下一集/上一集（带触控板防惯性连跳保护）；手机全屏支持上下滑切集；
  * **精准 Seek & 偏好自动记忆**：进度条支持拖拽与时间气泡预览，音量、静音、倍速（`0.75x`–`2.0x`）、偏好清晰度、弹幕与连播开关自动持久化。
* **完整片库浏览与本地片单**：发现频道、排行榜、多维筛选、上新日历、热搜/联想搜索、演员主页、多季切换、相关推荐、同步滚动弹幕、本地追剧收藏与自动续播历史。
* **单二进制极简部署**：Vue 3 构建产物通过 `go:embed` 内嵌进 Go 二进制，配合服务端 TTL 缓存、启动预热与 Gzip 压缩，1 核 512MB、1Mbps 小带宽 Linux 服务器即可流畅运行。

---

## 播放器快捷键

| 按键 / 手势 | 功能 |
|---|---|
| 单击画面 / `Space` / `K` | 播放 / 暂停 |
| 双击画面 / `F` | 进入 / 退出全屏 |
| `W` | 网页全屏 |
| 画面内滚轮 `↓` / `↑` | 切换下一集 / 上一集 |
| 全屏 `↓` / `↑`（非全屏 `Shift+↓`/`↑`、`N`/`P`） | 切换下一集 / 上一集 |
| `←` / `→` | 快退 / 快进 5 秒 |
| 长按 `→` | 临时 `2.0x` 倍速快进（松手恢复） |
| `M` / `+` / `-` | 静音 / 音量增减 10% |
| `D` | 开启 / 关闭弹幕 |
| `Esc` | 关闭选集抽屉 / 退出全屏 |

---

## 本地开发

环境要求：**Go 1.22+**、**Node.js 20+**（`ffmpeg` 仅作为兼容兜底与单集下载的可选依赖）。

### 1. 启动后端（默认监听 `:8080`）

```bash
cd backend
go run .
```

### 2. 启动前端热更新（默认 `:5173`，自动代理 `/api` 到 `:8080`）

```bash
cd frontend
npm install
npm run dev
```

浏览器访问 `http://localhost:5173`。

---

## 部署到 Linux 服务器

### 方式一：Docker Compose 一键部署（推荐）

```bash
docker compose up -d --build
```

默认监听 `8080` 端口，匿名设备档案与可选缓存持久化在 `./data`。

> 如果未来内置签名失效，可一键拉起外置 `openhongguo-signer` 容器，或在网页右上角「状态」弹窗内动态填写签名服务地址（无需重启）：
> ```bash
> OHG_SIGNER_URL=http://signer:19830 docker compose --profile signer up -d
> ```

### 方式二：单文件二进制部署

在本地执行构建（Windows 下运行 `.\build-linux.ps1`，或 Linux/macOS 手动构建）：

```bash
# 1. 构建前端（自动输出到 backend/web/dist）
cd frontend && npm ci && npm run build

# 2. 静态编译 Linux amd64 单二进制（内嵌前端）
cd ../backend
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o ../dist/openhongguo-web-linux-amd64 .
```

将 `dist/openhongguo-web-linux-amd64` 上传到服务器直接运行（配合 `deploy/openhongguo-web.service` 做 systemd 守护）：

```bash
mkdir -p /opt/openhongguo-web/data
chmod +x /opt/openhongguo-web/openhongguo-web-linux-amd64
/opt/openhongguo-web/openhongguo-web-linux-amd64 -addr :8080 -data /opt/openhongguo-web/data
```

### 搭配 Cloudflare 免费加速（推荐）

由于视频与 HEIC 封面均由浏览器直连上游 CDN，给你的 Linux 服务器域名套上 **Cloudflare 免费 Proxy / Tunnel** 后：
* 自动获得免费 **HTTPS**（开启浏览器硬件 AES-NI WebCrypto 解密加速）；
* 静态资源 `/assets/*`（含前端 WASM）由 Cloudflare 免费边缘缓存分发，极大节省源站流量。

---

## 环境变量与启动参数

| 环境变量 | CLI 参数 | 默认值 | 说明 |
|---|---|---|---|
| `OHG_ADDR` | `-addr` | `:8080` | HTTP 监听地址 |
| `OHG_DATA_DIR` | `-data` | `./data` | 存放匿名设备档案 `anonymous.json`、`settings.json` 与可选缓存 |
| `OHG_CACHE_MAX_MB` | `-cache-mb` | `512` | 服务端兜底缓存上限（MB） |
| `OHG_DEVICE_RESETS` | — | `3` | 单次调用遇匿名限流时自动更换设备的最大次数 |
| `OHG_FFMPEG_PATH` | `-ffmpeg` | 自动检测 | 可选，仅在兜底代理或下载时使用 |
| `OHG_SIGNER_URL` | `-signer-url` | 空（内置签名） | 可选外置 `openhongguo-signer` 服务地址 |
| `OHG_SIGNER_TOKEN` | `-signer-token` | 空 | 可选外置签名服务鉴权 Token |

---

## 致谢与许可证

* 底层协议与 SDK 来自 [`beilunyang/openhongguo`](https://github.com/beilunyang/openhongguo)（Apache-2.0），`backend/third_party/openhongguo` 中合入了上游社区的播放接口兼容修复与搜索封面字段补全。
* 前端 HEIC 解码基于 [`libheif-js`](https://github.com/catdad-experiments/libheif-js)。
* 本项目采用 [Apache License 2.0](LICENSE) 开源。
