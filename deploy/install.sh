#!/usr/bin/env bash
# 云屿网盘 · Ubuntu 一键安装 / 更新脚本（不使用 Docker）
#
# 用法：
#   sudo bash deploy/install.sh
#
# 可选环境变量（一般不需要改）：
#   NETDISK_PORT=8080          首次安装的端口（已有配置时以配置文件为准）
#   NETDISK_HOST=0.0.0.0       首次安装的监听地址
#   NETDISK_APP_DIR=/opt/netdisk
#   NETDISK_DATA_ROOT=/var/lib/netdisk
#   NETDISK_CONFIG_FILE=/etc/netdisk/config.json
#   NETDISK_USER=netdisk
#   NETDISK_SERVICE_NAME=netdisk
#   NETDISK_SKIP_FFMPEG=1      不自动安装 ffmpeg（视频缩略图会降级）
#   NETDISK_SKIP_NODE_INSTALL=1  没有 Node.js 20+ 时不要自动安装
set -Eeuo pipefail
IFS=$'\n\t'

SERVICE_NAME="${NETDISK_SERVICE_NAME:-netdisk}"
APP_DIR="${NETDISK_APP_DIR:-/opt/netdisk}"
DATA_ROOT="${NETDISK_DATA_ROOT:-/var/lib/netdisk}"
CONFIG_FILE="${NETDISK_CONFIG_FILE:-/etc/netdisk/config.json}"
RUN_USER="${NETDISK_USER:-netdisk}"
PORT="${NETDISK_PORT:-8080}"
HOST="${NETDISK_HOST:-0.0.0.0}"
PASSWORD_FILE="/root/netdisk-initial-password.txt"

log() { printf '\033[1;32m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m提示：\033[0m %s\n' "$*" >&2; }
fail() { printf '\033[1;31m错误：\033[0m %s\n' "$*" >&2; exit 1; }
trap 'printf "\033[1;31m安装中断（第 %s 行）\033[0m\n" "$LINENO" >&2' ERR

[ "$(id -u)" -eq 0 ] || fail "请使用 sudo 运行：sudo bash deploy/install.sh"
[ -r /etc/os-release ] || fail "无法识别系统，请确认这是 Ubuntu / Debian / Arch Linux 服务器。"
# shellcheck disable=SC1091
. /etc/os-release

SOURCE_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
[ -f "$SOURCE_DIR/server.js" ] && [ -f "$SOURCE_DIR/package.json" ] || fail "找不到项目文件，请在解压后的 yunyu-netdisk 目录中运行。"

# Arch 系发行版自动转交给 pacman 版安装脚本（兼容 ID_LIKE 中同时列出多个上游的系统）。
ARCH_LIKE=0
case " ${ID_LIKE:-} " in *" arch "*) ARCH_LIKE=1 ;; esac
if [ "${ID:-}" = "arch" ] || [ "${ID:-}" = "archlinux" ] || [ "$ARCH_LIKE" -eq 1 ]; then
  if [ -f "$SOURCE_DIR/deploy/install-arch.sh" ]; then
    log "检测到 Arch 系发行版（${PRETTY_NAME:-Arch Linux}），转交给 deploy/install-arch.sh …"
    exec bash "$SOURCE_DIR/deploy/install-arch.sh" "$@"
  fi
fi

case "${ID:-}" in ubuntu|debian) ;; *) warn "当前系统是 ${PRETTY_NAME:-未知}，本脚本针对 Ubuntu / Debian；Arch 请使用 deploy/install-arch.sh。" ;; esac
command -v apt-get >/dev/null 2>&1 || fail "需要 apt-get。Ubuntu/Debian 请使用本脚本；Arch 请使用 deploy/install-arch.sh，或参考 README 手动部署。"
command -v systemctl >/dev/null 2>&1 || fail "需要 systemd。此脚本不支持 WSL / 容器内没有 systemd 的环境。"
[[ "$SERVICE_NAME" =~ ^[A-Za-z0-9_.-]+$ ]] || fail "NETDISK_SERVICE_NAME 只能包含字母、数字、点、下划线和短横线。"

log "系统：${PRETTY_NAME:-Linux}"
log "项目目录：$SOURCE_DIR"
log "安装目录：$APP_DIR"

# ---------- 基础工具 ----------
export DEBIAN_FRONTEND=noninteractive
if ! command -v curl >/dev/null 2>&1; then
  log "安装基础工具 curl…"
  apt-get update -qq
  apt-get install -y -qq ca-certificates curl
fi

# ---------- Node.js 20+ ----------
node_major() {
  "$1" -p 'Number(process.versions.node.split(".")[0])' 2>/dev/null || echo 0
}
pick_node() {
  local candidate
  for candidate in "$(command -v node 2>/dev/null || true)" /usr/bin/node /usr/local/bin/node; do
    if [ -n "$candidate" ] && [ -x "$candidate" ] && [ "$(node_major "$candidate")" -ge 20 ]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 1
}
NODE_BIN="$(pick_node || true)"
if [ -z "$NODE_BIN" ]; then
  if [ "${NETDISK_SKIP_NODE_INSTALL:-0}" = "1" ]; then
    fail "需要 Node.js 20 或更高版本。请先安装 Node.js 22，再重新运行本脚本。"
  fi
  log "安装 Node.js 22 LTS（用于运行网盘服务）…"
  apt-get update -qq
  apt-get install -y -qq ca-certificates curl gnupg
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y -qq nodejs
  NODE_BIN="$(pick_node || true)"
fi
[ -n "$NODE_BIN" ] && [ "$(node_major "$NODE_BIN")" -ge 20 ] || fail "Node.js 安装失败或版本仍低于 20。"
NODE_DIR="$(dirname -- "$NODE_BIN")"
NPM_BIN=""
if [ -x "$NODE_DIR/npm" ]; then NPM_BIN="$NODE_DIR/npm"; else NPM_BIN="$(command -v npm || true)"; fi
[ -n "$NPM_BIN" ] || fail "未找到 npm，请检查 Node.js 是否完整安装（重新安装 Node.js 22 后再试）。"
log "Node.js $("$NODE_BIN" -v)  |  npm $("$NPM_BIN" -v)"

# ---------- ffmpeg（视频缩略图/时长/拍摄时间） ----------
if ! command -v ffmpeg >/dev/null 2>&1 || ! command -v ffprobe >/dev/null 2>&1; then
  if [ "${NETDISK_SKIP_FFMPEG:-0}" = "1" ]; then
    warn "未安装 ffmpeg：视频将使用通用图标，且无法读取视频时长与拍摄时间。"
  else
    log "安装 ffmpeg（稍等，约需一两分钟）…"
    apt-get update -qq
    apt-get install -y -qq --no-install-recommends ffmpeg
  fi
fi

# ---------- 运行用户与目录 ----------
if ! id "$RUN_USER" >/dev/null 2>&1; then
  log "创建系统用户 $RUN_USER（不能用于 SSH 登录）…"
  if getent group "$RUN_USER" >/dev/null 2>&1; then
    useradd --system --home-dir "$DATA_ROOT" --shell /usr/sbin/nologin -g "$RUN_USER" "$RUN_USER"
  else
    useradd --system --home-dir "$DATA_ROOT" --shell /usr/sbin/nologin --user-group "$RUN_USER"
  fi
fi
RUN_GROUP="$(id -gn "$RUN_USER")"
install -d -m 0755 -o root -g root "$APP_DIR"
install -d -m 0750 -o "$RUN_USER" -g "$RUN_GROUP" "$DATA_ROOT" "$DATA_ROOT/storage" "$DATA_ROOT/data"
CONFIG_DIR_NAME="$(dirname -- "$CONFIG_FILE")"
if [ ! -d "$CONFIG_DIR_NAME" ]; then
  install -d -m 0750 -o root -g "$RUN_GROUP" "$CONFIG_DIR_NAME"
fi

# ---------- 复制程序文件（不触碰数据目录与配置） ----------
if [ "$SOURCE_DIR" != "$APP_DIR" ]; then
  log "复制程序到 $APP_DIR …"
  rm -rf "$APP_DIR/lib" "$APP_DIR/public" "$APP_DIR/bin"
  cp -a "$SOURCE_DIR/server.js" "$SOURCE_DIR/package.json" "$APP_DIR/"
  for extra in lib public bin package-lock.json config.example.json README.md; do
    if [ -e "$SOURCE_DIR/$extra" ]; then
      cp -a "$SOURCE_DIR/$extra" "$APP_DIR/"
    fi
  done
fi
chown -R root:root "$APP_DIR"

# ---------- 首次安装写入配置（已有配置绝不覆盖） ----------
if [ ! -f "$CONFIG_FILE" ]; then
  log "生成配置文件 $CONFIG_FILE …"
  INIT_CONFIG_FILE="$CONFIG_FILE" INIT_PORT="$PORT" INIT_HOST="$HOST" \
  INIT_STORAGE="$DATA_ROOT/storage" INIT_DATA="$DATA_ROOT/data" \
  "$NODE_BIN" -e '
    const fs = require("fs");
    const path = require("path");
    const cfg = {
      host: process.env.INIT_HOST,
      port: Number(process.env.INIT_PORT),
      storageRoot: process.env.INIT_STORAGE,
      dataDir: process.env.INIT_DATA,
      tokenDays: 30,
      shareTokenDays: 7,
      reservedSpaceMB: 256
    };
    fs.mkdirSync(path.dirname(process.env.INIT_CONFIG_FILE), { recursive: true });
    fs.writeFileSync(process.env.INIT_CONFIG_FILE, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o640 });
  '
fi

CFG_TMP="$(mktemp)"
trap 'rm -f "$CFG_TMP"' EXIT
if ! NETDISK_CONFIG="$CONFIG_FILE" LIB_CONFIG="$APP_DIR/lib/config.js" "$NODE_BIN" -e '
  const { loadConfig } = require(process.env.LIB_CONFIG);
  const c = loadConfig();
  console.log(c.storageRoot);
  console.log(c.dataDir);
  console.log(c.host);
  console.log(c.port);
' > "$CFG_TMP"; then
  fail "配置文件 $CONFIG_FILE 无效，请根据 config.example.json 修正后重试。"
fi
mapfile -t CFG_INFO < "$CFG_TMP"
[ "${#CFG_INFO[@]}" -ge 4 ] || fail "无法解析配置文件的返回结果。"
STORAGE_ROOT="${CFG_INFO[0]}"
DATA_DIR="${CFG_INFO[1]}"
ACTUAL_HOST="${CFG_INFO[2]}"
ACTUAL_PORT="${CFG_INFO[3]}"
[ -n "$STORAGE_ROOT" ] && [ "$STORAGE_ROOT" != "/" ] || fail "storageRoot 不能是根目录 /。"
[ -n "$DATA_DIR" ] && [ "$DATA_DIR" != "/" ] || fail "dataDir 不能是根目录 /。"
[[ "$ACTUAL_PORT" =~ ^[0-9]+$ ]] && [ "$ACTUAL_PORT" -ge 1 ] && [ "$ACTUAL_PORT" -le 65535 ] || fail "配置中的 port 无效：$ACTUAL_PORT"

chown root:"$RUN_GROUP" "$CONFIG_FILE"
chmod 0640 "$CONFIG_FILE"
chown -R "$RUN_USER":"$RUN_GROUP" "$DATA_DIR"
chown -R "$RUN_USER":"$RUN_GROUP" "$STORAGE_ROOT"
install -d -m 0700 -o "$RUN_USER" -g "$RUN_GROUP" "$DATA_DIR"

# ---------- 安装依赖 ----------
log "安装 Node.js 依赖（sharp 会按服务器平台自动选择预编译包）…"
cd "$APP_DIR"
if [ -f "$APP_DIR/package-lock.json" ]; then
  "$NPM_BIN" ci --omit=dev --no-audit --no-fund
else
  "$NPM_BIN" install --omit=dev --no-audit --no-fund
fi

# ---------- 首次密码（不通过公开页面抢注初始化） ----------
INITIAL_PASSWORD=""
if [ ! -f "$DATA_DIR/user.json" ]; then
  log "生成随机访问密码（首次安装）…"
  INITIAL_PASSWORD="$(runuser -u "$RUN_USER" -- env NETDISK_CONFIG="$CONFIG_FILE" "$NODE_BIN" "$APP_DIR/bin/netdisk-admin.js" set-password --generate --quiet)" || fail "生成初始密码失败。"
  [ -n "$INITIAL_PASSWORD" ] || fail "生成初始密码失败（输出为空）。"
  ( umask 077; printf '%s\n' "$INITIAL_PASSWORD" > "$PASSWORD_FILE" )
  chmod 0600 "$PASSWORD_FILE"
else
  log "检测到已有访问密码，保留原有账号与数据。"
fi

# ---------- systemd 服务 ----------
# 注意：不要用 `systemd-escape --path` 生成这里的路径。它输出的是 unit 名称形式
# （如 var-lib-netdisk-data，没有前导 /），systemd 的 ReadWritePaths= 会忽略它。
# 这里直接写入绝对路径；两个目录都已在上方创建/确认存在，因此无需 "-" 前缀。
for cfg_path in "$DATA_DIR" "$STORAGE_ROOT"; do
  case "$cfg_path" in
    /*) ;;
    *) fail "dataDir 与 storageRoot 必须是绝对路径：$cfg_path" ;;
  esac
  case "$cfg_path" in
    *[[:space:]]*|*\"*|*\\*|*%*)
      fail "dataDir 和 storageRoot 的路径请不要包含空格、引号、反斜杠或百分号：$cfg_path"
      ;;
  esac
done
RW_PATHS="$DATA_DIR $STORAGE_ROOT"
PROTECT_HOME="ProtectHome=true"
for p in "$APP_DIR" "$NODE_BIN" "$CONFIG_FILE" "$STORAGE_ROOT" "$DATA_DIR"; do
  case "$p" in /home/*|/root/*|/run/user/*) PROTECT_HOME="ProtectHome=false" ;; esac
done

UNIT_FILE="/etc/systemd/system/${SERVICE_NAME}.service"
log "写入 systemd 服务 $UNIT_FILE …"
cat > "$UNIT_FILE" <<EOF
[Unit]
Description=Yunyu NetDisk - private cloud drive
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$RUN_USER
Group=$RUN_GROUP
WorkingDirectory=$APP_DIR
Environment=NODE_ENV=production
Environment="NETDISK_CONFIG=$CONFIG_FILE"
ExecStart="$NODE_BIN" "$APP_DIR/server.js"
Restart=on-failure
RestartSec=3
TimeoutStopSec=20
KillSignal=SIGTERM
$PROTECT_HOME
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ReadWritePaths=$RW_PATHS
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectKernelLogs=true
ProtectControlGroups=true
RestrictSUIDSGID=true
RestrictRealtime=true
LockPersonality=true
CapabilityBoundingSet=
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
SystemCallArchitectures=native
LimitNOFILE=65536
UMask=0077

[Install]
WantedBy=multi-user.target
EOF
chmod 0644 "$UNIT_FILE"

# 防御性校验：确认写入的可写路径与配置完全一致，避免再次出现相对路径被 systemd 忽略。
RW_WRITTEN="$(sed -n 's/^ReadWritePaths=//p' "$UNIT_FILE")"
case " $RW_WRITTEN " in
  *" $DATA_DIR "*) ;;
  *) fail "生成的 systemd 单元缺少 dataDir 可写路径：$DATA_DIR" ;;
esac
case " $RW_WRITTEN " in
  *" $STORAGE_ROOT "*) ;;
  *) fail "生成的 systemd 单元缺少 storageRoot 可写路径：$STORAGE_ROOT" ;;
esac

systemctl daemon-reload
systemctl enable "$SERVICE_NAME" >/dev/null
systemctl restart "$SERVICE_NAME"

# ---------- 健康检查 ----------
CHECK_URL="$(CHECK_HOST="$ACTUAL_HOST" CHECK_PORT="$ACTUAL_PORT" "$NODE_BIN" -e '
  let h = process.env.CHECK_HOST;
  if (h === "0.0.0.0") h = "127.0.0.1";
  else if (h === "::") h = "[::1]";
  else if (h.includes(":") && !h.startsWith("[")) h = "[" + h + "]";
  console.log(`http://${h}:${process.env.CHECK_PORT}/healthz`);
')"
HEALTHY=0
for _ in $(seq 1 20); do
  if curl -fsS --noproxy '*' --max-time 2 "$CHECK_URL" >/dev/null 2>&1; then HEALTHY=1; break; fi
  sleep 0.5
done
if [ "$HEALTHY" -ne 1 ]; then
  warn "服务未通过健康检查，以下是最近日志："
  systemctl --no-pager --full status "$SERVICE_NAME" >&2 || true
  journalctl -u "$SERVICE_NAME" -n 60 --no-pager >&2 || true
  fail "网盘服务启动失败，请根据上面的日志排查。"
fi

# ---------- 防火墙提示（仅在 UFW 已启用时放行） ----------
if command -v ufw >/dev/null 2>&1 && LC_ALL=C ufw status 2>/dev/null | grep -q '^Status: active'; then
  ufw allow "${ACTUAL_PORT}/tcp" comment 'Yunyu NetDisk' >/dev/null || true
  log "UFW 已启用，已放行 TCP ${ACTUAL_PORT} 端口。"
else
  log "如服务器启用了防火墙或云安全组，请放行 TCP ${ACTUAL_PORT} 端口。"
fi

# ---------- 完成输出 ----------
echo
echo "=============================================================="
echo "  云屿网盘已安装并启动"
echo "=============================================================="
if [ "$ACTUAL_HOST" = "0.0.0.0" ] || [ "$ACTUAL_HOST" = "::" ]; then
  IPS="$(hostname -I 2>/dev/null || true)"
  if [ -n "${IPS// /}" ]; then
    OLD_IFS="$IFS"
    IFS=$' \t\n'
    for ip in $IPS; do
      [ -n "$ip" ] || continue
      case "$ip" in
        *:*) echo "  访问地址：http://[$ip]:${ACTUAL_PORT}" ;;
        *)   echo "  访问地址：http://${ip}:${ACTUAL_PORT}" ;;
      esac
    done
    IFS="$OLD_IFS"
  else
    echo "  访问地址：http://<服务器IP>:${ACTUAL_PORT}"
  fi
else
  case "$ACTUAL_HOST" in
    *:*) echo "  访问地址：http://[${ACTUAL_HOST}]:${ACTUAL_PORT}" ;;
    *)   echo "  访问地址：http://${ACTUAL_HOST}:${ACTUAL_PORT}" ;;
  esac
fi
echo "  云服务器还需要在控制台的安全组里放行 TCP ${ACTUAL_PORT} 端口。"
echo
if [ -n "$INITIAL_PASSWORD" ]; then
  echo "  初始访问密码：${INITIAL_PASSWORD}"
  echo "  （只显示这一次；同时保存在仅 root 可读的 ${PASSWORD_FILE}，记录后请删除该文件）"
else
  echo "  访问密码：保留原有密码（如需重置，见下方命令）"
fi
echo
echo "  存储目录：${STORAGE_ROOT}"
echo "  数据目录：${DATA_DIR}"
echo "  配置文件：${CONFIG_FILE}"
echo "  查看状态：systemctl status ${SERVICE_NAME}"
echo "  查看日志：journalctl -u ${SERVICE_NAME} -f"
echo "  重启服务：systemctl restart ${SERVICE_NAME}"
echo
echo "  重置访问密码："
echo "    sudo -u ${RUN_USER} env NETDISK_CONFIG=${CONFIG_FILE} ${NODE_BIN} ${APP_DIR}/bin/netdisk-admin.js set-password"
echo
echo "  提醒：当前是 HTTP 直连，登录密码和文件内容在公网传输时不加密。"
echo "        请使用强密码，不要复用其他网站密码；更稳妥的做法见 README 的安全说明。"
echo "=============================================================="
