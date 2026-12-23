# 云屿网盘（Yunyu NetDisk）

一个可以直接部署在 Ubuntu 服务器上的轻量私人网盘，不使用 Docker，主要面向网页使用。
界面简洁、手机友好：文件管理之外，照片与视频会按拍摄时间自动整理成时间线，并支持带可选密码与有效期的公开分享链接。

> 当前按你的要求采用 **IP 直连 + HTTP**，暂不配置 HTTPS。公网使用时请先阅读下方[安全说明](#安全说明公网-http-必读)。

![云屿网盘 · 照片时间线](docs/preview-photos.png)

| 文件管理 | 手机端时间线 |
| :---: | :---: |
| ![文件管理](docs/preview-files.png) | ![手机端照片时间线](docs/preview-mobile-photos.png) |

网页端「全部 / 照片 / 视频」页都有右侧竖向时间线滑块，**按住拖动时页面就实时滚动到对应日期**（上端最新、下端最早），松手后停留在该位置。「全部」把照片和视频按日期混在一起：

![网页端竖向时间线滑块与实时滚动](docs/preview-scrubber-drag.png)

网页端新增「全部」入口，把照片和视频按日期放在同一条时间线里（左侧导航与手机底栏都有）：

![网页端全部时间线](docs/preview-all.png)

---

## 功能

- **所有文件**：文件夹浏览、新建文件夹、上传文件/整个文件夹、拖拽上传、重命名、移动、批量选择、下载。
- **可靠的大文件上传**：4 MB 分片、失败重试、刷新页面或重启服务后仍可断点续传（续传信息保留 7 天）。
- **照片时间线**：自动扫描图片，优先读取 EXIF 拍摄时间；缺失时（1.4.0 起）先尝试 `手机备份/YYYY-MM-DD/` 的目录日期，再回退到文件修改时间；按天分组、从新到旧排列。
- **视频时间线**：安装 ffmpeg 后自动生成封面、时长，并读取视频元数据里的拍摄时间。
- **🍥 鱼板品牌图标（1.5.0）**：网页 logo/favicon 与安卓 App 图标的云朵换成鱼板（白色扇贝边 + 粉色漩涡）；App 启动图标保持淡蓝背景。
- **时间线快速定位（1.5.0）**：网页端「全部 / 照片 / 视频」页右侧有竖向滑块，拖动时页面实时滚动对应日期；「全部」把照片和视频按日期混合展示。安卓 App 2.8.0 同样是右侧竖向滑块，拖动时实时滚动/加载；跳到旧日期后仍可向上滑回较新内容。
- **在线查看**：图片大图查看、视频/音频播放、左右切换、移动端滑动切换、键盘方向键与 Esc。
- **公开分享**：文件或文件夹都能生成随机链接；可设有效期（1/7/30 天或永久）和访问密码；随时撤回；重命名/移动后链接自动跟随。
- **回收站**：删除先进入回收站，可恢复或彻底删除；公开分享随源文件删除而失效。
- **安卓 App（2.8.0）**：淡蓝淡粉主题、右侧竖向时间线滑块（拖动时实时滚动/加载）、相册时间线分页与懒加载、长按照片查看详情/保存/分享/删除、全屏看图、720p 自动预转码视频播放、完整文件管理，以及打开即自动备份到 `手机备份/YYYY-MM-DD/`（SHA-256 去重）。详见下方安卓章节。
- **单用户密码登录**：密码用 scrypt 加盐哈希保存；登录会话保存在服务端，可过期、可吊销；按 IP 限制暴力尝试。
- **无数据库、无 Redis、无构建步骤**：Node.js + Express + 原生 HTML/CSS/JS，元数据是本地 JSON，部署和备份都简单。

---

## 服务器要求

- Ubuntu 22.04 / 24.04（Debian 系通常也可），x86_64 或 arm64。
- 有 `sudo` 或 root 权限，systemd，能访问外网（安装 Node.js 依赖和 ffmpeg）。
- 建议至少 1 核 / 1 GB 内存；实际占用主要取决于照片缩略图、视频转码封面和访问量。
- 云服务器安全组放行你选择的 TCP 端口（默认 `8080`）。

一键脚本会负责：

1. 检测并安装 Node.js 22 LTS（已有 Node.js 20+ 则沿用）；
2. 安装 ffmpeg（用于视频封面和拍摄时间；可用 `NETDISK_SKIP_FFMPEG=1` 跳过）；
3. 创建不能登录的 `netdisk` 系统用户；
4. 把程序复制到 `/opt/netdisk`，生成 `/etc/netdisk/config.json`，数据放入 `/var/lib/netdisk`；
5. 用 `npm ci --omit=dev` 安装依赖；
6. **自动生成一个随机强密码**（不会开放网页抢注初始化）；
7. 写入 hardening 过的 systemd 服务，开机自启、自动重启；
8. 启动并做健康检查；如果 UFW 已启用，会自动放行端口。

---

## 一键部署

### 1. 把项目上传到服务器

在你自己电脑上，进入包含 `netdisk` 文件夹的目录，执行（把 `ubuntu` 和 IP 换成你的）：

```bash
scp -r netdisk ubuntu@服务器IP:/tmp/yunyu-netdisk
ssh ubuntu@服务器IP
```

### 2. 登录服务器后运行安装脚本

```bash
cd /tmp/yunyu-netdisk
sudo bash deploy/install.sh
```

> 不要把项目上传到 `/opt/netdisk` 再运行脚本；脚本会把程序复制到 `/opt/netdisk`，在原始上传目录里运行最清晰。重复运行安装脚本是**升级**，不会覆盖配置、账号和文件。

### 3. 放行端口

- **云服务器**：到云厂商控制台的「安全组 / 防火墙」里放行入站 `TCP 8080`。
- **UFW**：如果服务器启用了 UFW，脚本会自动放行；它不会替你启用 UFW，也不会改动 SSH 端口。
- 如果 8080 已被占用，可以首次安装时换一个端口（已有配置时以配置文件为准）：

```bash
sudo NETDISK_PORT=8090 bash deploy/install.sh
```

### 4. 登录并改密码

终端会打印访问地址（例如 `http://123.45.67.89:8080`）和**初始随机密码**。初始密码只显示一次，同时保存在服务器的 `/root/netdisk-initial-password.txt`（仅 root 可读）；记下来后建议删除该文件。

浏览器打开地址 → 输入初始密码 → 进入后可点左下角（手机端在右上角）钥匙图标修改密码。修改后其他设备的登录会全部退出。密码至少 10 位，建议用密码管理器生成并保存。

### Arch Linux 一键部署

项目现在自带 Arch 专用脚本 `deploy/install-arch.sh`（使用 `pacman` / systemd）：安装或升级的用法与 Ubuntu 相同：

```bash
cd 解压后的/yunyu-netdisk-1.5.0
sudo bash deploy/install.sh            # 在 Arch 上会自动转交给 deploy/install-arch.sh
# 也可以直接运行：
sudo bash deploy/install-arch.sh
```

- 缺少的 `nodejs`、`npm`、`ffmpeg` 会用 `pacman` 安装；`sharp` 仍由 `npm ci --omit=dev` 按 Arch 架构自动装预编译包。
- 同样创建 `netdisk` 系统用户与 `/opt/netdisk`、`/etc/netdisk/config.json`、`/var/lib/netdisk` 默认目录，自动生成初始密码并写入 `/root/netdisk-initial-password.txt`。
- systemd 单元与 Ubuntu 版一致地启用 `ProtectSystem=strict` 等加固，并把 `dataDir` / `storageRoot` 正确写入 `ReadWritePaths`。
- 已启用 UFW 或 firewalld 时会尝试自动放行端口；使用裸 nftables/iptables 或云安全组时，请自己放行 TCP 8080。
- 若 pacman 包数据库过旧导致首次安装失败，先执行一次 `sudo pacman -Syu` 更新系统，再重新运行脚本。重复运行即为升级，保留配置、密码、文件和安卓备份索引。
- 首次安装可用 `sudo NETDISK_PORT=8090 bash deploy/install-arch.sh` 换端口；其他 `NETDISK_*` 环境变量与 Ubuntu 脚本一致。

> 下面「手动部署」以 Ubuntu/Debian 的 apt 为例；Arch 用户直接用上面的脚本即可。

---

## 手动部署（不想用一键脚本时）

```bash
# 1. 安装 Node.js 20+、npm、ffmpeg（示例：NodeSource 22）
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs ffmpeg

# 2. 准备程序目录
sudo mkdir -p /opt/netdisk /etc/netdisk /var/lib/netdisk
sudo cp -a server.js package.json package-lock.json lib public bin config.example.json README.md /opt/netdisk/
sudo cp config.example.json /etc/netdisk/config.json
sudo nano /etc/netdisk/config.json          # 至少确认端口与路径

# 3. 安装生产依赖
cd /opt/netdisk
sudo npm ci --omit=dev --no-audit --no-fund

# 4. 创建专用用户并授权
sudo useradd --system --home-dir /var/lib/netdisk --shell /usr/sbin/nologin --user-group netdisk
sudo chown -R root:root /opt/netdisk
sudo chown -R netdisk:netdisk /var/lib/netdisk
sudo chown root:netdisk /etc/netdisk/config.json
sudo chmod 640 /etc/netdisk/config.json

# 5. 在前台试运行（另开终端设置密码）
sudo -u netdisk env NETDISK_CONFIG=/etc/netdisk/config.json /usr/bin/node /opt/netdisk/bin/netdisk-admin.js set-password
sudo -u netdisk env NETDISK_CONFIG=/etc/netdisk/config.json /usr/bin/node /opt/netdisk/server.js
# 浏览器访问 http://服务器IP:8080 验证后 Ctrl+C

# 6. 配置 systemd
sudo cp deploy/netdisk.service /etc/systemd/system/netdisk.service
sudo nano /etc/systemd/system/netdisk.service   # 如实际路径/用户名不同请改
sudo systemctl daemon-reload
sudo systemctl enable --now netdisk
```

手动部署时请确保 systemd 的 `ReadWritePaths` 包含你的 `storageRoot` 与 `dataDir`。最省事的办法仍是使用一键脚本。

---

## 默认目录与配置

| 内容 | 默认位置（属于运行用户 `netdisk`） |
| --- | --- |
| 程序 | `/opt/netdisk`（root 所有，仅升级时由 root 改写） |
| 配置文件 | `/etc/netdisk/config.json` |
| 网盘文件（照片、视频、文档等） | `/var/lib/netdisk/storage` |
| 元数据（密码哈希、会话、分享、安卓备份索引、缩略图、上传临时文件、回收站） | `/var/lib/netdisk/data` 与存储目录内的 `.uploads` / `.trash` |
| 初始密码（仅首次，root 可读） | `/root/netdisk-initial-password.txt` |

`/etc/netdisk/config.json`：

```json
{
  "host": "0.0.0.0",
  "port": 8080,
  "storageRoot": "/var/lib/netdisk/storage",
  "dataDir": "/var/lib/netdisk/data",
  "tokenDays": 30,
  "shareTokenDays": 7,
  "reservedSpaceMB": 256,
  "videoCacheMaxMB": 4096,
  "mediaTimezone": "Asia/Shanghai"
}
```

- `host` / `port`：监听地址与端口。`0.0.0.0` 表示所有 IPv4 网卡。
- `storageRoot`：网盘文件的实际根目录，可指向挂载的大容量磁盘，例如 `/mnt/data/netdisk`。
- `dataDir`：**必须与 storageRoot 分开**，且不能在 storageRoot 里面；存放密码哈希、会话和缩略图等，安装脚本会设为仅运行用户可访问。不要在页面上分享这个目录。
- `tokenDays`：登录保持天数（1–3650）。
- `shareTokenDays`：受密码保护分享解锁后，浏览器记住访问权限的天数（不会超过分享本身有效期）。
- `reservedSpaceMB`：上传前为系统保留的磁盘余量，避免把系统盘写满。
- `videoCacheMaxMB`（可选，默认 4096）：服务端自动预转码的视频（720p）缓存放在 `dataDir/video-cache`，超过该上限自动清理最旧的缓存；删除这个缓存目录后，启动/重新扫描或下次点播时会重新生成。运行环境需要 `ffmpeg`（安装脚本已经安装）。
- `mediaTimezone`（可选，默认 `Asia/Shanghai`）：解释 EXIF / 视频里没有写时区的拍摄时间所用的 IANA 时区；带 `Z` 或显式偏移的时间按绝对时刻解析。服务器系统时区即使是 UTC，也能正确显示中国手机拍摄的本地时间。

> 修改配置后执行 `sudo systemctl restart netdisk`。如果修改了 `storageRoot` / `dataDir`，systemd 还需要新路径的写权限：重新运行一次 `sudo bash deploy/install.sh` 即可（它会保留你的配置和数据，同时重新生成 `ReadWritePaths`）。

### 换到大容量数据盘

```bash
sudo systemctl stop netdisk
sudo mkdir -p /mnt/data/netdisk
sudo chown -R netdisk:netdisk /mnt/data/netdisk
# 把原文件搬过去（如果已有数据）：sudo rsync -a /var/lib/netdisk/storage/ /mnt/data/netdisk/
sudo nano /etc/netdisk/config.json    # 把 storageRoot 改为 /mnt/data/netdisk
cd /tmp/yunyu-netdisk
sudo bash deploy/install.sh           # 保留已有数据/密码，更新服务可写路径
```

已有文件也可以直接复制到 `storageRoot` 下再在界面点「重新扫描」；请保证文件属主是运行用户（可执行 `sudo chown -R netdisk:netdisk <目录>`）。`storageRoot` 下的 `.trash`、`.uploads` 和以 `.` 开头的名字是系统保留/隐藏项，界面不会显示，也不建议手动放文件。

---

## 使用说明

### 所有文件

- 右上角「上传文件」可多选；「上传文件夹」会保留子目录结构（支持 `webkitdirectory` 的桌面浏览器，如 Chrome / Edge）。
- 可直接把文件拖进文件区域上传到**当前文件夹**。
- 上传面板显示每个文件的进度、失败原因；失败可点「重试」。重试会从服务器已收到的字节继续；刷新页面后重新选择同一个文件，会尽量自动续传（同路径、同名、同大小、同修改时间，7 天内）。
- 点「选择」进入多选模式后，可批量移动/删除；`Esc` 退出。
- 文档等非媒体文件点击后直接下载；悬停卡片或点 `⋯` 可查看、下载、分享、重命名、移动、删除。
- 删除会进入「回收站」；清空回收站或「彻底删除」才真正释放磁盘。

### 照片与视频

- 点左侧（手机底部）「照片」或「视频」查看时间线；按天分组、从新到旧。
- 图片拍摄时间优先取 EXIF 的 `DateTimeOriginal / CreateDate`，没有则用 `手机备份/YYYY-MM-DD` 的目录日期，再没有才用文件修改时间；无时区的 EXIF 时间按 `mediaTimezone`（默认 `Asia/Shanghai`）解释。
- 视频拍摄时间与时长需要 ffmpeg（`ffprobe`）；封面由 ffmpeg 抽取。没有 ffmpeg 或视频没有 `creation_time` 时，视频仍会出现在时间线里；日期在有 `手机备份/YYYY-MM-DD` 目录时按目录日期，否则回退到文件时间，封面显示为通用占位。
- 若从服务器外部（SSH、scp、挂载盘）直接拷入媒体，点「重新扫描」；通过网页上传的会自动更新。
- 在查看器中：方向键/左右按钮切换（手机可左右滑）、`Esc` 关闭、右上角可分享或下载原文件。
- **浏览器直接播放能力取决于视频编码**：H.264 + AAC 的 MP4 兼容性最好；部分 MKV/AVI/HEVC/ProRes 等浏览器不支持，查看器会给出提示，可下载后用本地播放器打开。本系统不做在线转码。
- **图片格式**：JPG / PNG / GIF / WebP / AVIF / BMP 等通常可直接看大图；TIFF / HEIC / HEIF 会尝试用 sharp 转成预览图（支持情况取决于服务器上的 sharp 预编译库与源文件），不支持时会提示，可下载原图。最稳妥是上传 JPG。
- 缩略图保存在 `dataDir/thumbs`，时间线索引在 `dataDir/index.json`；这些是缓存/索引，删除后会自动重建（会重新读取 EXIF / ffprobe）。

### 分享

- 在文件或文件夹的 `⋯` 菜单点「分享」，或在查看器右上角点分享。
- 有效期默认 7 天，可选 1 天 / 30 天 / 永久；访问密码可选（至少 6 位）。不设密码时，任何拿到链接的人都能访问。
- 创建后会显示 `http://你的IP:端口/s/随机串` 链接。**HTTP 页面不属于安全上下文，浏览器通常不开放 Clipboard API**，系统会自动回退到兼容复制；如果仍无法复制，会弹出可全选复制的链接框。
- 「分享」页面列出所有链接，可复制、在新标签页打开、撤回。撤回后立即失效。
- 移动/重命名被分享的文件或文件夹，链接会自动更新指向；删除被分享内容时，分享会被撤回。
- 分享链接是 bearer token（持有即可访问）；请只发给信任的人，敏感内容应设密码和短有效期。
- 分享页手机友好：文件分享可预览/下载；文件夹分享可逐级浏览、预览媒体、单独下载每个文件（不提供整夹打包下载）。

### 修改密码 / 忘记密码

- 已登录：左下角（手机右上角）钥匙图标。
- 忘记密码或有终端权限的人可直接重置（会立即让所有已登录设备失效）：

```bash
sudo -u netdisk env NETDISK_CONFIG=/etc/netdisk/config.json /usr/bin/node /opt/netdisk/bin/netdisk-admin.js set-password
```

如果 `node` 不在 `/usr/bin/node`，请使用 `which node` 的完整路径。可以用 `sudo -u netdisk ... netdisk-admin.js status` 查看目录和登录状态。密码不会明文保存。

---

## 安卓 App（云屿 2.8.0：淡蓝淡粉主题、相册浏览、文件管理与自动备份）

服务端从 **1.1.0** 起提供安卓备份接口；**1.2.0** 起增加分页时间线、按需视频转码与缓存；**1.3.0** 起增加 `/api/media/info` 媒体详情接口（分辨率/时长）；**1.3.2** 增加时间线 `from` 日期定位，并将网页与 App 统一为淡蓝淡粉配色；**1.4.0** 修复旧备份时间线日期兜底（`手机备份/日期目录`、`takenAt`、`mediaTimezone`、旧索引重算）；**1.5.0** 将网页端照片/视频页的进度条改为右侧竖向滑块，并支持拖动时实时滚动，安卓 App 2.8.0 同步改为右侧竖向滑块与实时滚动（1.1.1 起安装脚本同时支持 Arch Linux）。升级方式与平时一样：上传 1.5.0 部署包到服务器、解压后运行 `sudo bash deploy/install.sh`（Arch 会自动使用 `install-arch.sh`）。脚本会保留原有配置、访问密码、文件与分享数据；升级后 `curl http://127.0.0.1:8080/healthz` 会返回 `{"ok":true,"version":"1.5.0","backup":true}`。

**云屿 2.8.0 App 能做什么**

- **淡蓝淡粉主题**：App 与网页端统一换成更柔和的淡蓝 `#A8E1FA` / 淡粉 `#F8BBCD` / 白配色，搭配浅蓝 `#3E95B8` 与柔粉 `#B15C7E` 文字点缀；网页端重绘登录、侧栏、文件卡片、照片时间线、分享页的底色/描边/阴影，并新增渐变按钮/品牌标记、悬停上浮、底部弹层、标签切换、卡片与导航的轻柔动效（尊重 `prefers-reduced-motion`）。App 的淡蓝淡粉渐变主卡/按钮/选中胶囊、品牌标记、导航选中态、弹层也同步换肤，保留原布局。
- **相册首页**：打开 App 默认进入照片/视频时间线（底部四个入口：相册、文件、备份、我的）；可筛选全部 / 照片 / 视频，3 列缩略图，点开全屏查看。
- **右侧竖向时间线滑块（2.8.0 / 服务端 1.5.0）**：贴相册右侧，上端「最新」、下端「最早」并带年份/月份刻度；拖动时气泡跟手显示日期，**列表在拖动过程中就实时滚动/加载对应日期**，不是松手后才显示。若目标已在当前几页里会立刻滚到对应日期；若更早则 130ms 防抖后从服务端 `from` 取页并保留旧内容避免闪白；松手时补发最终请求。滚动时滑块跟随当前可见日期；点「刷新」回最新。网页端照片/视频页也有同样交互。
- **时间线日期修复（1.4.0）**：没有 EXIF 的照片、没有 creation_time 的视频，按备份目录日期归位；App 备份会随上传携带 `takenAt` 作为兜底。旧索引会自动重算，老照片不会因为后来补传而被当成最新。
- **长按照片/视频**：弹出带蓝粉渐变拖动条的底部菜单，提供「查看详情 / 保存原片 / 分享 / 删除到回收站 / 取消」；详情显示宽高/分辨率、视频时长、大小、拍摄时间、文件修改时间和服务器路径。
- **按需加载 / 省流量**：时间线每次只从服务端取 60 项，滑到底才取下一页；只有屏幕内可见的格子才请求小尺寸缩略图，划走即取消；全屏看照片先用 1440px 压缩预览，只有点「保存原图」才下载原文件。
- **视频自动预转码（1.5.0）**：视频上传完成后，服务端自动排队用 ffmpeg 转成 720p H.264/AAC 并缓存；服务启动和「重新扫描」时也会把索引里尚未转码/缓存失效的视频补转 720p。**App 2.8.0 只保留 720p 转码版**，不再提供原画直连 / 480p / 均衡选择；刚上传立即点开若仍在转码，会显示进度并自动等待。查看器会适配状态栏/挖孔/手势导航安全区，点视频画面可隐藏或显示上下信息栏。相邻视频不会预加载。
- **文件管理**：底栏「文件」可以进入文件夹、新建文件夹、上传任意文件（1 MB 分片）、重命名、移动（文件夹选择器）、多选、删除到回收站、分享当前项目、查看/复制/撤回已创建分享；文件可按需保存到手机。文件页的更多菜单也能保存到手机。
- **自动备份**：仍会在每次打开或回到 App 时自动检查手机照片和视频，只上传未备份内容到 `手机备份/YYYY-MM-DD/`，默认仅 Wi-Fi，后台/锁屏继续上传。

**服务端新增接口（1.3.0 起；1.3.2 / 1.4.0 扩展时间线）**

- 媒体读取接口 `/api/video`、`/api/download`、`/api/thumb` 除 Cookie 外也接受 `?token=<会话令牌>`（1.5.0），用于部分安卓机型原生播放器在 Range 请求中丢失 Cookie 的兼容；令牌等同登录凭据，不要把带 token 的 URL 外传。
- `GET /api/media/info?path=...`（1.3.0）：图片或视频详情，按需返回 `width`、`height`、`durationMs`、`size`、`mtime` 等（图片用 sharp，视频用 ffprobe；不预计算全库）。非图片/视频返回 400、缺失 404、未登录 401。
- `GET /api/timeline?limit=60&type=all|image|video&cursor=...&from=毫秒&before=...`：分页返回时间线；返回 `total`、`nextCursor`、`prevCursor`、`range:{newest,oldest}` 与按月计数的 `months`。`from`（1.3.2）返回 `d <= from` 的第一页；`cursor` 向更早翻页，`before`（1.5.0）从当前页第一项向更新方向取一页并保持日期倒序，用于跳到旧日期后再向上滑回。非法参数返回 400，cursor 与 before 互斥。1.4.0 起每个条目带 `ds` 日期来源（`exif` / `ffprobe` / `backup-folder` / `mtime`），旧索引没有 `ds` 会自动重算。不传 `limit`/`type`/`cursor`/`from`/`before` 时保持原来一次返回完整索引，兼容旧网页。
- `POST /api/upload/start` 新增可选 `takenAt`（毫秒，1.4.0）：安卓备份传手机拍摄时间，`finish` 后写入文件修改时间；格式非法或不在 2000 年至今 +2 天范围内返回 400。
- `GET /api/video/status?path=...&quality=low|medium`：查询按需转码状态（`ready` / `processing` / `failed` / `unavailable`）。
- `POST /api/video/prepare` `{path, quality}`：开始或复用转码任务；`GET /api/video?path=...&quality=low|medium|original`：播放（前两种为缓存 MP4，`original` 为原片），支持 Range。
- 转码任务并发 1，缓存放在 `dataDir/video-cache`，默认上限 4GB（`videoCacheMaxMB` 可调）；预设固定，不接受客户端注入任意 ffmpeg 参数。

**原有自动备份行为（App 1.0.0 起）**

- 备份目录固定为 `手机备份/YYYY-MM-DD/`，照片和视频按**拍摄日期**放在同一天目录（优先 `DATE_TAKEN` / 图片 EXIF，其次添加/修改时间的本地日期）。
- 默认只允许 Wi-Fi / 以太网上传；App 的「备份」页有「允许使用移动网络」开关，可按需开启。
- 上传由带进度通知的前台服务执行，锁屏或切到后台后仍继续；通知提供「停止」按钮，App 的「备份」页显示状态和实时进度。登录会话会自动续期。
- 每个文件计算 SHA-256：服务端 `/api/backup/check` 会告诉 App 哪些内容已经存在；上传时服务端再次校验哈希，遇到同内容直接返回已有位置，不保留重复文件。所以**重装 App、清除 App 数据或换手机后**不会重复上传同一批内容。
- 文件在网页端被重命名/移动时，备份索引会跟随更新；删除移入回收站时索引移除，之后重新备份可以再上传。网页端手动上传的文件不经过 App 的哈希索引，因此不会自动被识别为「手机已备份」。
- 索引保存在 `dataDir/backups.json`（只含哈希、相对路径、大小与时间，不含文件内容），备份数据目录时请一并保留。

安卓 App 的 APK、安装步骤、权限说明与构建方法见安卓工程目录中的 `README.md`。App 只做「手机 → 云屿」备份，不包含自动恢复到手机的功能；照片/视频可以通过「保存原片」或文件页「保存到手机」手动保存。

---

## 安全说明（公网 HTTP 必读）

你明确要求暂不使用 HTTPS、直接用公网 IP 访问，本系统按这个前提交付。但必须清楚：

- **HTTP 不加密传输**：登录密码、会话 Cookie、分享密码、上传/下载的文件内容都可能被路径上的网络设备、运营商或公共 Wi-Fi 上的人看到或篡改。它不是端到端加密网盘。
- **请使用强且唯一的访问密码**（安装脚本已生成 16 位随机密码；不要改成常用弱密码），不要把本系统用于存放一旦泄露就会造成重大损失的敏感资料。
- 更稳妥但仍不折腾证书的做法：只允许家里/公司/VPN/Tailscale 的内网地址访问，或在云安全组只放行你的固定来源 IP；必要时再在以后再套 Nginx/Caddy + HTTPS。
- 分享链接是随机长串，但仍属于「知道链接即可访问」；对敏感文件请设访问密码与较短有效期，不要发到公开群/论坛。分享密码同样明文经过 HTTP，不可当作对抗网络窃听的加密手段。
- 已做的应用层防护：
  - 密码使用 Node 内置 scrypt 加盐哈希；登录后使用服务端保存的随机会话令牌（Cookie `HttpOnly`、`SameSite=Lax`），可过期、可一键全部吊销；修改密码会让其他会话失效。
  - 登录失败按来源 IP 限速（默认 15 分钟内 5 次，锁定 15 分钟；状态在内存中，重启服务会清空）。
  - 分享可选密码，解锁尝试同样按 IP 限速；有效期内、撤回后立即失效。
  - 所有文件 API 都经过相对路径解析、隐藏内部目录校验与逐级符号链接检查；`dataDir` 与 `storageRoot` 强制分离，普通文件接口无法访问 `.trash` / `.uploads` 或 `dataDir`。
  - HTML、SVG 等可能携带脚本的文件永远以下载（`attachment`）返回并附加 `nosniff` + 沙箱 CSP；只有安全的位图/视频/音频类型允许内联预览。
  - 全局 CSP（不允许内联脚本/eval、禁止被嵌入 iframe）、同源写请求校验、`Referrer-Policy: no-referrer`、分享页 `noindex`。
  - 默认不开放「首次访问设置管理员密码」；密码只能由有服务器权限的人通过 CLI 设置，避免公网部署后被路人抢注。
  - 安卓 App 只保存经 Android Keystore AES-GCM 加密的登录会话，不保存访问密码；HTTP 下会话与上传内容仍在网络中明文传输，公共网络请谨慎使用。
  - systemd 以非 root 专用用户运行，启用 `NoNewPrivileges`、`ProtectSystem=strict`、`ProtectHome=true`、独立临时目录、仅允许数据目录可写等限制（若数据路径位于 `/home` 或 `/root`，安装脚本会自动关闭 `ProtectHome`）。

---

## 运维

```bash
sudo systemctl status netdisk          # 运行状态
sudo journalctl -u netdisk -f          # 实时日志
sudo systemctl restart netdisk         # 重启
curl http://127.0.0.1:8080/healthz     # 健康检查（按你的端口调整）
```

### 升级

把新版本目录上传到服务器（保留旧目录不动），进入新目录重新执行 `sudo bash deploy/install.sh`。
脚本会更新 `/opt/netdisk` 程序与依赖、重建 systemd 单元并重启服务，**不会覆盖 `/etc/netdisk/config.json`、`/var/lib/netdisk` 里的账号、分享或文件**（以默认路径为例；自定义路径同理）。

升级前建议先备份，并在升级后访问一次确认。

### 备份与恢复

备份应同时包含配置、`storageRoot` 与 `dataDir`（包括隐藏的 `.trash`、`.uploads` 和 `dataDir/thumbs`；缓存可选）：

```bash
sudo systemctl stop netdisk
sudo tar czf ~/netdisk-backup-$(date +%F).tar.gz /etc/netdisk /var/lib/netdisk
sudo systemctl start netdisk
```

恢复：停止服务，解压回相同路径，确认属主为 `root:netdisk`（配置用 0640）和 `netdisk:netdisk`（数据目录），重新运行安装脚本或启动服务。
备份里有 `user.json`、`secret.key`、`shares.json` 等敏感数据，请妥善保管。

### 卸载

```bash
sudo systemctl disable --now netdisk
sudo rm -f /etc/systemd/system/netdisk.service
sudo systemctl daemon-reload
# 以下按需执行；会删除程序/配置/数据，请先确认！
sudo rm -rf /opt/netdisk /etc/netdisk
sudo rm -rf /var/lib/netdisk
sudo userdel netdisk 2>/dev/null || true
sudo rm -f /root/netdisk-initial-password.txt
```

---

## 常见问题

**打不开网页？**
先在服务器本机 `curl http://127.0.0.1:8080/healthz`。如果本机正常，检查云安全组、UFW 和 `config.json` 的 `host/port`；查看 `systemctl status netdisk` 与 `journalctl -u netdisk -n 100 --no-pager`。

**视频没有封面、时间不对？**
确认服务器有 `ffmpeg` 和 `ffprobe`：`which ffmpeg ffprobe`。没有就 `sudo apt-get install -y ffmpeg`，然后 `sudo systemctl restart netdisk`，再到视频页点「重新扫描」。日志会打印是否检测到 ffmpeg/ffprobe。

**照片没有按拍摄时间分组 / 老照片排到了最上面？**
先升级到 1.5.0 并重启服务；旧索引缺 `ds` 会自动重算一次，也可在网页点「重新扫描」。新版的日期顺序是：EXIF / 视频创建时间 → `手机备份/YYYY-MM-DD/` 目录日期 → 文件修改时间。没有 EXIF 的旧备份如果原本在 `手机备份/日期` 目录里，会自动按目录日期归位；新备份的 `takenAt` 也会写入文件时间。若文件既没有 EXIF/创建时间、又放在 `手机备份` 之外，或在手机 MediaStore 里的拍摄日期本身就是添加/复制当天，服务器只能按文件时间或目录日期排序；可把文件放到 `手机备份/对应日期/` 后重新扫描，或修正手机上的拍摄日期后重新备份。文件内容不完整不会成为原因：备份上传有 SHA-256 校验，未传完不会提交进时间线。

**视频/照片打不开？**
浏览器可能不支持该编码/格式。查看器会显示原因；请点下载用本地播放器打开。HEIC 等格式的预览取决于 sharp 解码能力，不保证；建议转成 JPEG 后上传。

**上传大文件失败 / 中断？**
分片上传已支持重试和跨重启续传。失败时点上传面板的「重试」；刷新后重新选择同一个文件可自动接上。超过 7 天的未完成上传会被清理。若服务器磁盘剩余空间低于 `reservedSpaceMB` 会拒绝新上传并返回 507。

**日志出现 `ReadWritePaths= path is not absolute`、启动时报 `EROFS: read-only file system`？**
这是 1.0.0 安装脚本的一个已修复缺陷：旧脚本用 `systemd-escape --path` 生成路径，得到的是没有前导 `/` 的 unit 名称，导致 systemd 忽略可写路径。请换用 **1.0.1 或更新版本**的安装脚本；或者立即在服务器上执行：

```bash
sudo cp /etc/systemd/system/netdisk.service /etc/systemd/system/netdisk.service.bak
sudo sed -i 's|^ReadWritePaths=.*|ReadWritePaths=/var/lib/netdisk/data /var/lib/netdisk/storage|' /etc/systemd/system/netdisk.service
sudo systemctl daemon-reload
sudo systemctl restart netdisk
curl -fsS http://127.0.0.1:8080/healthz
```

若你修改过 `storageRoot` / `dataDir`，请把上面的路径换成实际的绝对路径（用空格分隔）。新版脚本会直接写入绝对路径，不再受此问题影响。

**改了存储路径后服务起不来？**
多半是 systemd 沙箱只允许旧路径可写。重新运行 `sudo bash deploy/install.sh` 生成新的 `ReadWritePaths`，并确保目录属主是 `netdisk`。路径不能是 `/`，`dataDir` 也不能位于 `storageRoot` 内部（启动时会直接报错）。

**怎么用自己的域名？**
当前只做了 IP + HTTP。要使用域名并启用 HTTPS 时，需要在 Nginx/Caddy 反向代理上终止 TLS，把代理转发到 `127.0.0.1:8080`（`config.json` 可将 `host` 改成 `127.0.0.1`，仅本机监听）。注意本程序的写请求同源校验使用 `Host` 比对；如果通过反向代理访问，要保留原始 Host 头（例如 Nginx `proxy_set_header Host $host;`），并确保代理与访问用的域名一致。启用 HTTPS 后建议把登录 Cookie 加上 Secure（当前因 HTTP 需求未加）。

**我能在手机浏览器上传吗？**
可以。点「上传文件」即可多选照片/视频；手机浏览器一般不支持文件夹选择，所以「上传文件夹」会按浏览器能力自动隐藏或不显示。照片/视频时间线、查看器、滑动手势和底部导航都做了手机适配。

---

## 本地开发与测试

```bash
cd netdisk
npm ci                 # 或 npm install
node bin/netdisk-admin.js set-password
node server.js          # 默认读取项目根目录 config.json，缺省为本地 ./storage、./data
```

默认没有 `config.json` 也能跑（会在项目根目录下创建 `storage`、`data` 的默认位置）。在生产环境请按上文用 `/etc/netdisk/config.json` 和环境变量 `NETDISK_CONFIG` 指定。

测试：

```bash
npm test
```

- 使用 Node 内置 `node:test`，不需要额外测试框架；测试会在系统临时目录创建并清理临时存储，不触碰真实数据。
- 覆盖认证与限速、路径穿越/隐藏目录、分片上传/幂等重试/跨重启续传、Range/缓存、缩略图、危险文件下载头、时间线、重命名/移动冲突、回收站、分享（密码、有效期、撤回、路径隔离）、修改密码吊销会话等。
- 在 Windows 上无管理员权限时，符号链接逃逸测试会因 `EPERM` 自动 skip（Linux 上应正常执行）；同一套代码在 Linux 服务器上会校验符号链接路径。

技术栈：Node.js 20+、Express 4、sharp、exifr、mime-types；前端原生 HTML/CSS/JS；无前端构建、无数据库、无 Docker。

---

## 目录结构

```
netdisk/
├── server.js                 # 后端入口：API、认证、上传、分享、安全中间件
├── lib/
│   ├── config.js             # 配置读取与校验
│   ├── util.js               # 路径安全、名称校验、文件类型
│   ├── auth.js               # scrypt 密码、随机令牌、登录限速
│   ├── store.js              # JSON 元数据存储
│   ├── thumbs.js             # 图片/视频缩略图（sharp + ffmpeg，并发限制）
│   └── timeline.js           # 媒体时间线索引（EXIF/ffprobe，增量复用缓存）
├── bin/netdisk-admin.js      # 设置/重置密码、清除会话、查看状态
├── public/
│   ├── index.html / app.js / style.css    # 网盘主界面
│   ├── share.html / share.js / share.css  # 公开分享页
│   ├── icons.svg / favicon.svg / robots.txt
├── deploy/
│   ├── install.sh            # Ubuntu/Debian 安装（Arch 会自动转交 install-arch.sh）
│   ├── install-arch.sh       # Arch Linux（pacman）安装/更新
│   └── netdisk.service       # systemd 参考单元
├── test/                     # 单元测试与 API 集成测试
├── config.example.json
├── package.json / package-lock.json
└── README.md
```
