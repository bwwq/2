"""
Cookie 刷新服务

Flask HTTP 服务，通过 Camoufox 浏览器自动化完成 nexos.ai 登录流程（含 Turnstile 验证），
提取最新 cookie 返回给调用方。

端点：
  POST /refresh  — 传入 email/password，返回新 cookie
  GET  /health   — 健康检查
"""

import logging
import os
import random
import threading
import time

from flask import Flask, jsonify, request

from camoufox.sync_api import Camoufox
from playwright.sync_api import Page

# ========== 日志 ==========
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(threadName)s] %(levelname)s - %(message)s",
    datefmt="%Y-%m-%d %H:%M:%S",
)
logger = logging.getLogger("RefreshServer")

# ========== 配置 ==========
USE_PROXY = os.environ.get("USE_PROXY", "true").lower() == "true"
LOCAL_PROXY = os.environ.get("LOCAL_PROXY", "http://host.docker.internal:7897")
REFRESH_TIMEOUT = int(os.environ.get("REFRESH_TIMEOUT", "180"))  # 秒

# 浏览器操作串行化锁
_browser_lock = threading.Lock()

app = Flask(__name__)


# ========== Turnstile 处理（复用自 1.py） ==========

def check_turnstile_token(page: Page) -> bool:
    """检查 Turnstile 验证 token 是否已生成"""
    try:
        return page.evaluate("""() => {
            const el = document.querySelector('input[name^="cf-turnstile-response"]');
            return el ? (el.value && el.value.length > 0) : false;
        }""")
    except:
        return False


def _get_turnstile_frame(page: Page):
    """通过 page.frames 按 URL 找到 Turnstile iframe"""
    for frame in page.frames:
        if frame.url and "challenges.cloudflare.com" in frame.url:
            return frame
    return None


def _click_turnstile_checkbox(page: Page) -> bool:
    """
    通过 frame_element().bounding_box() 定位 iframe，坐标点击复选框。
    iframe 内部 DOM 被完全混淆，这是唯一可靠方式。
    """
    cf_frame = _get_turnstile_frame(page)
    if not cf_frame:
        return False

    try:
        el = cf_frame.frame_element()
        box = el.bounding_box()
        if not box or box["width"] < 20:
            logger.debug(f"iframe bounding_box 异常: {box}")
            return False

        # 复选框在 iframe 内部左侧约 28px，垂直居中
        x = box["x"] + 28 + random.uniform(-3, 3)
        y = box["y"] + box["height"] / 2 + random.uniform(-3, 3)
        logger.info(
            f"点击 Turnstile 复选框: ({x:.0f}, {y:.0f}), "
            f"iframe 尺寸={box['width']:.0f}x{box['height']:.0f}"
        )
        page.mouse.click(x, y)
        return True
    except Exception as e:
        logger.debug(f"frame_element 点击失败: {e}")
        return False


def solve_turnstile(page: Page, max_attempts: int = 10) -> bool:
    """
    解决 Turnstile 验证：
    1. 短暂等待 managed 模式自动通过
    2. 通过坐标点击复选框
    """
    logger.info("等待 Turnstile...")
    for i in range(10):
        time.sleep(1)
        if check_turnstile_token(page):
            logger.info(f"Turnstile 自动通过（{i + 1}s）")
            return True
        if _get_turnstile_frame(page):
            break

    for attempt in range(max_attempts):
        logger.info(f"Turnstile 点击尝试 {attempt + 1}/{max_attempts}")

        if not _click_turnstile_checkbox(page):
            time.sleep(3)
            if check_turnstile_token(page):
                logger.info("Turnstile 自动通过")
                return True
            continue

        # 等待 token 生成
        for _ in range(15):
            time.sleep(1)
            if check_turnstile_token(page):
                logger.info("Turnstile 验证通过")
                return True

        logger.warning(f"第 {attempt + 1} 次点击未通过，重试...")
        time.sleep(2)

    logger.error("Turnstile 最终失败")
    return False


# ========== 页面操作辅助（复用自 1.py） ==========

def fill_field(page: Page, selectors: list, value: str, timeout: int = 30000) -> bool:
    """按选择器列表依次尝试填充字段"""
    for sel in selectors:
        try:
            loc = page.locator(sel).first
            loc.wait_for(state="visible", timeout=timeout)
            loc.fill(value)
            return True
        except:
            continue
    return False


def click_btn(page: Page, selectors: list, timeout: int = 30000) -> bool:
    """按选择器列表依次尝试点击按钮"""
    for sel in selectors:
        try:
            page.locator(sel).first.click(timeout=timeout)
            return True
        except:
            continue
    return False


def dismiss_cookie_banner(page: Page):
    """关闭 cookie 同意弹窗"""
    for text in ["OK, understood", "Accept", "Accept all", "接受", "同意", "I agree", "OK"]:
        try:
            btn = page.locator(f"button:has-text('{text}')").first
            if btn.is_visible(timeout=1000):
                btn.click()
                logger.info(f"已关闭 cookie 弹窗: {text}")
                time.sleep(0.5)
                return
        except:
            continue


# ========== 核心刷新逻辑 ==========

def do_refresh(email: str, password: str) -> dict:
    """
    通过浏览器自动化完成登录并提取 cookie。
    流程：打开登录页 → 填凭据 → 解 Turnstile → 提交 → 提取 cookie
    """
    # 清理代理环境变量防止干扰 Camoufox
    for k in ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY",
              "http_proxy", "https_proxy", "all_proxy"]:
        os.environ.pop(k, None)

    proxy_config = {"server": LOCAL_PROXY} if USE_PROXY else None

    logger.info(f"开始刷新: {email}, 代理={USE_PROXY}")

    with Camoufox(
        headless=True,
        os="windows",
        geoip=True,
        window=(1280, 720),
        humanize=True,
        locale="zh-CN",
        proxy=proxy_config,
    ) as browser:
        page: Page = browser.new_page()

        # 打开登录页
        page.goto("https://workspace.nexos.ai/authorization/login", timeout=60000)
        time.sleep(random.uniform(2, 3))
        dismiss_cookie_banner(page)
        time.sleep(1)

        # 填写登录凭据
        fill_field(
            page,
            ["input[name='identifier']", "input[type='email']",
             '[data-testid="auth-input-traits-email"]'],
            email,
        )
        fill_field(
            page,
            ["input[name='password']", "input[type='password']",
             '[data-testid="auth-password-password"]'],
            password,
        )
        time.sleep(random.uniform(0.5, 1.5))

        # 解 Turnstile 验证
        if not solve_turnstile(page):
            raise RuntimeError("Turnstile 验证失败")

        # 点击登录按钮
        click_btn(
            page,
            ["button[name='method']", "button:has-text('Sign in')",
             '[data-testid="auth-submit-method"]'],
        )
        time.sleep(5)

        # 等待登录完成（页面跳转离开 login/authorization）
        for _ in range(10):
            current_url = page.url
            if "login" not in current_url and "authorization" not in current_url:
                break
            time.sleep(1)

        # 提取 cookie
        cookies = page.context.cookies()
        cookie_str = "; ".join(f"{c['name']}={c['value']}" for c in cookies)

        if not cookie_str:
            raise RuntimeError("登录后未获取到 cookie")

        # 检查是否包含关键 cookie（session 相关）
        cookie_names = {c["name"] for c in cookies}
        logger.info(f"获取到 {len(cookies)} 个 cookie: {cookie_names}")

        return {
            "cookies": cookie_str,
            "cookie_count": len(cookies),
        }


# ========== Flask 路由 ==========

@app.route("/health", methods=["GET"])
def health():
    return jsonify({"status": "ok", "service": "cookie-refresher"})


@app.route("/refresh", methods=["POST"])
def refresh():
    data = request.get_json(force=True)
    email = data.get("email")
    password = data.get("password")

    if not email or not password:
        return jsonify({"error": "缺少 email 或 password 参数"}), 400

    logger.info(f"收到刷新请求: {email}")

    # 串行化浏览器操作，防止资源竞争
    acquired = _browser_lock.acquire(timeout=REFRESH_TIMEOUT)
    if not acquired:
        logger.error(f"获取浏览器锁超时（{REFRESH_TIMEOUT}s），另一个刷新正在进行")
        return jsonify({"error": "刷新服务繁忙，请稍后重试"}), 503

    try:
        result = do_refresh(email, password)
        logger.info(f"刷新成功: {email}, cookie 长度={len(result['cookies'])}")
        return jsonify(result)
    except Exception as e:
        logger.error(f"刷新失败: {email}, 错误={e}")
        return jsonify({"error": str(e)}), 500
    finally:
        _browser_lock.release()


# ========== 入口 ==========

if __name__ == "__main__":
    port = int(os.environ.get("REFRESH_PORT", "5000"))
    logger.info(f"Cookie 刷新服务启动于 :{port}")
    app.run(host="0.0.0.0", port=port, threaded=True)
