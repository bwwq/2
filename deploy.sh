#!/bin/bash
# nexos2api 一键部署脚本（Debian/Ubuntu）
# 用法: curl -fsSL <raw_url>/deploy.sh | bash
#   或: bash deploy.sh [选项]
#
# 选项:
#   --port 3000          API 监听端口（默认 3000）
#   --api-key <key>      设置 API Key（留空则不鉴权）
#   --docker             使用 Docker 部署（默认直接部署）
#   --install-dir <dir>  安装目录（默认 /opt/nexos2api）

set -e

# ==================== 默认配置 ====================
INSTALL_DIR="/opt/nexos2api"
PORT=3000
API_KEY=""
USE_DOCKER=false
REPO_URL="https://github.com/bwwq/2.git"
SERVICE_NAME="nexos2api"

# ==================== 解析参数 ====================
while [[ $# -gt 0 ]]; do
  case $1 in
    --port) PORT="$2"; shift 2 ;;
    --api-key) API_KEY="$2"; shift 2 ;;
    --docker) USE_DOCKER=true; shift ;;
    --install-dir) INSTALL_DIR="$2"; shift 2 ;;
    *) echo "未知参数: $1"; exit 1 ;;
  esac
done

# ==================== 颜色输出 ====================
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m'

info()  { echo -e "${GREEN}[INFO]${NC} $1"; }
warn()  { echo -e "${YELLOW}[WARN]${NC} $1"; }
error() { echo -e "${RED}[ERROR]${NC} $1"; exit 1; }

# ==================== 检查 root ====================
if [ "$EUID" -ne 0 ]; then
  error "请使用 root 权限运行: sudo bash deploy.sh"
fi

info "=== nexos2api 一键部署 ==="
info "安装目录: $INSTALL_DIR"
info "端口: $PORT"
info "部署方式: $([ "$USE_DOCKER" = true ] && echo 'Docker' || echo '直接部署')"
echo ""

# ==================== Docker 部署 ====================
if [ "$USE_DOCKER" = true ]; then
  info "检查 Docker..."
  if ! command -v docker &>/dev/null; then
    info "安装 Docker..."
    curl -fsSL https://get.docker.com | sh
    systemctl enable --now docker
  fi

  if ! docker compose version &>/dev/null; then
    info "安装 Docker Compose 插件..."
    apt-get update && apt-get install -y docker-compose-plugin
  fi

  info "克隆仓库..."
  rm -rf "$INSTALL_DIR"
  git clone "$REPO_URL" "$INSTALL_DIR"

  # 生成 .env
  cat > "$INSTALL_DIR/.env" <<EOF
PORT=$PORT
HOST=0.0.0.0
API_KEYS=$API_KEY
AUTH_ENABLED=$([ -n "$API_KEY" ] && echo 'true' || echo 'false')
MAX_ERROR_COUNT=3
MIN_ACTIVE_ACCOUNTS=3
HEALTH_CHECK_INTERVAL=1800000
AUTO_REGISTER_INTERVAL=3600000
ACCOUNTS_SOURCE=/data/nexos_accounts.json
REGISTER_COUNT=5
EOF

  # 初始化空 accounts.json
  [ ! -f "$INSTALL_DIR/accounts.json" ] && echo '[]' > "$INSTALL_DIR/accounts.json"

  # 创建数据目录
  mkdir -p "$(dirname "$INSTALL_DIR")/demo"
  [ ! -f "$(dirname "$INSTALL_DIR")/demo/nexos_accounts.json" ] && echo '[]' > "$(dirname "$INSTALL_DIR")/demo/nexos_accounts.json"

  info "构建并启动容器..."
  cd "$INSTALL_DIR"
  docker compose up -d --build

  info "=== Docker 部署完成 ==="
  info "服务地址: http://$(hostname -I | awk '{print $1}'):$PORT"
  info "查看日志: docker compose -f $INSTALL_DIR/docker-compose.yml logs -f"
  exit 0
fi

# ==================== 直接部署 ====================

# 1. 安装系统依赖
info "更新系统并安装依赖..."
apt-get update -qq
apt-get install -y -qq curl git

# 2. 安装 Node.js 20
if ! command -v node &>/dev/null || [ "$(node -v | cut -d. -f1 | tr -d v)" -lt 20 ]; then
  info "安装 Node.js 20..."
  curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
  apt-get install -y -qq nodejs
fi
info "Node.js 版本: $(node -v)"

# 3. 克隆仓库
if [ -d "$INSTALL_DIR/.git" ]; then
  info "更新已有仓库..."
  cd "$INSTALL_DIR"
  git pull --ff-only || { warn "git pull 失败，重新克隆"; rm -rf "$INSTALL_DIR"; git clone "$REPO_URL" "$INSTALL_DIR"; }
else
  info "克隆仓库..."
  rm -rf "$INSTALL_DIR"
  git clone "$REPO_URL" "$INSTALL_DIR"
fi

cd "$INSTALL_DIR"

# 4. 安装依赖
info "安装 npm 依赖..."
npm ci --production

# 5. 生成 .env
info "生成配置文件..."
cat > "$INSTALL_DIR/.env" <<EOF
PORT=$PORT
HOST=0.0.0.0
API_KEYS=$API_KEY
AUTH_ENABLED=$([ -n "$API_KEY" ] && echo 'true' || echo 'false')
MAX_ERROR_COUNT=3
MIN_ACTIVE_ACCOUNTS=3
HEALTH_CHECK_INTERVAL=1800000
AUTO_REGISTER_INTERVAL=3600000
REGISTER_COUNT=5
EOF

# 6. 初始化 accounts.json
[ ! -f "$INSTALL_DIR/accounts.json" ] && echo '[]' > "$INSTALL_DIR/accounts.json"

# 7. 创建 systemd 服务
info "配置 systemd 服务..."
cat > /etc/systemd/system/${SERVICE_NAME}.service <<EOF
[Unit]
Description=nexos2api 多账号代理服务
After=network.target

[Service]
Type=simple
WorkingDirectory=$INSTALL_DIR
ExecStart=$(which node) index.js
Restart=always
RestartSec=5
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable "$SERVICE_NAME"
systemctl restart "$SERVICE_NAME"

# 8. 等待启动
sleep 2
if systemctl is-active --quiet "$SERVICE_NAME"; then
  info "服务启动成功"
else
  error "服务启动失败，请查看日志: journalctl -u $SERVICE_NAME -n 50"
fi

# ==================== 完成 ====================
IP=$(hostname -I | awk '{print $1}')
echo ""
info "========================================="
info "  nexos2api 部署完成!"
info "========================================="
echo ""
info "服务地址:  http://$IP:$PORT"
[ -n "$API_KEY" ] && info "API Key:   $API_KEY"
echo ""
info "常用命令:"
info "  查看状态:  systemctl status $SERVICE_NAME"
info "  查看日志:  journalctl -u $SERVICE_NAME -f"
info "  重启服务:  systemctl restart $SERVICE_NAME"
info "  停止服务:  systemctl stop $SERVICE_NAME"
echo ""
info "导入账号:  curl -X POST http://localhost:$PORT/admin/import"
info "查看账号:  curl http://localhost:$PORT/admin/accounts"
info "模型列表:  curl http://localhost:$PORT/v1/models"
echo ""
