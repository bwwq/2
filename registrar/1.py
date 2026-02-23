"""
Workspace 自动化脚本 (无头多线程版本)
"""

from playwright.sync_api import Page
from camoufox.sync_api import Camoufox
import time
import random
import string
from pathlib import Path
import requests
import re
import json
import os
import logging
import threading
import subprocess
from concurrent.futures import ThreadPoolExecutor, as_completed

# ========== 配置 ==========
THREAD_COUNT = 4
REGISTER_COUNT = 12

USE_PROXY = True
LOCAL_PROXY = "http://127.0.0.1:7897"

DUCKMAIL_API = "https://api.duckmail.sbs"
DUCKMAIL_PROXY = LOCAL_PROXY if USE_PROXY else None
DUCKMAIL_API_KEY = "dk_8a32f7fc42612ae6d123eca3a4f6cf99dac284688bc0295d683fc80da10b7681"

OUTPUT_FILE = Path("demo/nexos_accounts.json")
_file_lock = threading.Lock()

# ========== 日志 ==========
def setup_logger():
    lgr = logging.getLogger("NexosBot")
    lgr.setLevel(logging.INFO)
    if not lgr.handlers:
        ch = logging.StreamHandler()
        ch.setLevel(logging.DEBUG)
        fmt = logging.Formatter(
            '%(asctime)s [%(threadName)s] %(levelname)s - %(message)s',
            datefmt='%Y-%m-%d %H:%M:%S',
        )
        ch.setFormatter(fmt)
        lgr.addHandler(ch)
    return lgr

logger = setup_logger()


# ========== 邮箱服务 ==========
class DuckMailService:
    """每个线程独立实例，互不干扰"""

    def __init__(self, api_url: str, proxy: str = None, api_key: str = None):
        self.api_url = api_url.rstrip('/')
        self.token = None
        self.email = None
        self.password = None
        self.session = requests.Session()
        if proxy:
            self.session.proxies = {"http": proxy, "https": proxy}
        if api_key:
            self.session.headers.update({"Authorization": f"Bearer {api_key}"})

    def create_temp_email(self) -> str | None:
        try:
            domain = "duckmail.sbs"
            r = self.session.get(f"{self.api_url}/domains", timeout=10)
            if r.status_code == 200:
                domains = r.json().get('hydra:member', [])
                if domains:
                    domain = random.choice(domains)['domain']

            username = ''.join(random.choices(string.ascii_lowercase + string.digits, k=10))
            self.email = f"{username}@{domain}"
            self.password = ''.join(random.choices(string.ascii_letters + string.digits, k=12))

            payload = {"address": self.email, "password": self.password}
            r = self.session.post(f"{self.api_url}/accounts", json=payload, timeout=20)
            if r.status_code != 201:
                logger.error(f"邮箱创建失败: {r.status_code} - {r.text[:200]}")
                return None

            r2 = self.session.post(f"{self.api_url}/token", json=payload, timeout=20)
            if r2.status_code != 200:
                logger.error(f"获取邮箱 token 失败: {r2.status_code}")
                return None

            self.token = r2.json().get('token')
            self.session.headers.update({"Authorization": f"Bearer {self.token}"})
            logger.info(f"邮箱就绪: {self.email}")
            return self.email
        except Exception as e:
            logger.error(f"邮箱申请异常: {e}")
            return None

    def get_emails(self) -> list[dict]:
        if not self.token:
            return []
        try:
            r = self.session.get(f"{self.api_url}/messages", params={"page": 1}, timeout=20)
            if r.status_code != 200:
                return []
            result = []
            for msg in r.json().get('hydra:member', []):
                detail = self._detail(msg['id'])
                if not detail:
                    continue
                html = detail.get('html', [])
                result.append({
                    'id': detail.get('id'),
                    'subject': detail.get('subject', ''),
                    'text_content': detail.get('text', '') or '',
                    'html_content': ''.join(html) if isinstance(html, list) else str(html),
                })
            return result
        except Exception as e:
            logger.error(f"获取邮件异常: {e}")
            return []

    def _detail(self, msg_id):
        try:
            r = self.session.get(f"{self.api_url}/messages/{msg_id}", timeout=10)
            return r.json() if r.status_code == 200 else None
        except:
            return None

    def wait_verification_code(self, pattern: str = r'(\d{6})', timeout: int = 60) -> str | None:
        logger.info(f"等待验证码: {self.email}")
        start = time.time()
        seen = set()
        while time.time() - start < timeout:
            for m in self.get_emails():
                mid = m.get('id')
                if mid in seen:
                    continue
                seen.add(mid)
                content = m.get('text_content', '') + ' ' + m.get('html_content', '')
                content = re.sub('<[^<]+?>', ' ', content)
                match = re.search(pattern, content, re.IGNORECASE)
                if match:
                    code = match.group(1) if match.groups() else match.group(0)
                    logger.info(f"验证码: {code}")
                    return code
            time.sleep(5)
        logger.error("验证码等待超时")
        return None


# ========== 工具函数 ==========
def generate_password(length: int = 10) -> str:
    chars = [
        random.choice(string.ascii_uppercase),
        random.choice(string.ascii_lowercase),
        random.choice(string.digits),
        random.choice('!@#$%^&*'),
    ]
    chars.extend(random.choices(string.ascii_letters + string.digits + '!@#$%^&*', k=length - 4))
    random.shuffle(chars)
    return ''.join(chars)


def save_account(data: dict):
    """线程安全写入"""
    with _file_lock:
        OUTPUT_FILE.parent.mkdir(parents=True, exist_ok=True)
        accounts = []
        if OUTPUT_FILE.exists():
            try:
                accounts = json.loads(OUTPUT_FILE.read_text(encoding='utf-8'))
            except:
                pass
        accounts.append(data)
        OUTPUT_FILE.write_text(json.dumps(accounts, indent=2, ensure_ascii=False), encoding='utf-8')


# ========== Turnstile 处理 ==========
# 关键发现：
# - Cloudflare iframe 的 src/name 属性在 DOM 中为空，CSS 选择器无法匹配
# - iframe 内部元素被高度混淆，标准 DOM 查询返回 0 个可交互元素
# - 必须通过 page.frames 按 URL 找到 frame，再用 frame_element() 获取 bounding box
# - 复选框位于 iframe 内部左侧约 28px 处，垂直居中


def check_turnstile_token(page: Page) -> bool:
    try:
        return page.evaluate("""() => {
            const el = document.querySelector('input[name^="cf-turnstile-response"]');
            return el ? (el.value && el.value.length > 0) : false;
        }""")
    except:
        return False


def _get_turnstile_frame(page: Page):
    """通过 page.frames 按 URL 找到 Turnstile frame"""
    for frame in page.frames:
        if frame.url and 'challenges.cloudflare.com' in frame.url:
            return frame
    return None


def _click_turnstile_checkbox(page: Page) -> bool:
    """
    通过 frame_element().bounding_box() 定位 iframe 位置，坐标点击复选框。
    这是唯一可靠的方式，因为 iframe 内部 DOM 被完全混淆。
    """
    cf_frame = _get_turnstile_frame(page)
    if not cf_frame:
        return False

    try:
        # frame_element() 返回 iframe 在父页面中的 ElementHandle
        el = cf_frame.frame_element()
        box = el.bounding_box()
        if not box or box['width'] < 20:
            logger.debug(f"iframe bounding_box 异常: {box}")
            return False

        # 复选框在 iframe 内部左侧约 28px，垂直居中
        x = box['x'] + 28 + random.uniform(-3, 3)
        y = box['y'] + box['height'] / 2 + random.uniform(-3, 3)
        logger.info(f"点击 Turnstile 复选框: ({x:.0f}, {y:.0f}), iframe 尺寸={box['width']:.0f}x{box['height']:.0f}")
        page.mouse.click(x, y)
        return True
    except Exception as e:
        logger.debug(f"frame_element 点击失败: {e}")
        return False


def solve_turnstile(page: Page, max_attempts: int = 10) -> bool:
    """
    1. 短暂等待 managed 模式自动通过
    2. 通过 frame_element().bounding_box() 坐标点击复选框
    """
    # 等待 Turnstile iframe 加载
    logger.info("等待 Turnstile...")
    for i in range(10):
        time.sleep(1)
        if check_turnstile_token(page):
            logger.info(f"Turnstile 自动通过（{i+1}s）")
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


# ========== 页面操作辅助 ==========
def click_btn(page: Page, selectors: list, timeout: int = 30000) -> bool:
    for sel in selectors:
        try:
            page.locator(sel).first.click(timeout=timeout)
            return True
        except:
            continue
    return False


def fill_field(page: Page, selectors: list, value: str, timeout: int = 30000) -> bool:
    for sel in selectors:
        try:
            loc = page.locator(sel).first
            loc.wait_for(state="visible", timeout=timeout)
            loc.fill(value)
            return True
        except:
            continue
    return False


def dismiss_cookie_banner(page: Page):
    # 精确匹配该站点的 "OK, understood" 按钮，再尝试通用文本
    for text in ['OK, understood', 'Accept', 'Accept all', '接受', '同意', 'I agree', 'OK']:
        try:
            btn = page.locator(f"button:has-text('{text}')").first
            if btn.is_visible(timeout=1000):
                btn.click()
                logger.info(f"已关闭 cookie 弹窗: {text}")
                time.sleep(0.5)
                return
        except:
            continue


# ========== 单次注册 ==========
def register_one(worker_id: int) -> dict | None:
    # 清理代理环境变量防止干扰 Camoufox
    for k in ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']:
        os.environ.pop(k, None)

    proxy_config = {"server": LOCAL_PROXY} if USE_PROXY else None
    mail = DuckMailService(DUCKMAIL_API, DUCKMAIL_PROXY, DUCKMAIL_API_KEY)

    try:
        with Camoufox(
            headless=True,
            os="windows",
            geoip=True,
            window=(1280, 720),
            humanize=True,
            locale="zh-CN",
            proxy=proxy_config,
        ) as browser:
            start_time = time.time()
            page: Page = browser.new_page()

            # === 注册页面 ===
            page.goto("https://workspace.nexos.ai/authorization/login", timeout=60000)
            time.sleep(random.uniform(2, 3))
            dismiss_cookie_banner(page)
            time.sleep(1)

            click_btn(page, ['[data-testid="login-page-sign-up-link"]', '[data-discover="true"]', 'a:has-text("Sign up")'])
            time.sleep(random.uniform(2, 3))

            email = mail.create_temp_email()
            if not email:
                logger.error(f"[#{worker_id}] 邮箱创建失败，放弃")
                return None

            # 填邮箱 → 解 Turnstile → 提交
            fill_field(page, ['[data-testid="auth-input-traits-email"]', 'input[name="traits.email"]'], email)
            time.sleep(random.uniform(0.5, 1.5))
            solve_turnstile(page)
            click_btn(page, ['[data-testid="auth-submit-method"]', 'button[name="method"]'])
            time.sleep(3)

            # 填密码 → 解 Turnstile → 提交
            password = generate_password(random.randint(8, 12))
            fill_field(page, ['[data-testid="auth-password-password"]', 'input[name="password"]'], password)
            time.sleep(random.uniform(0.5, 1.5))
            solve_turnstile(page)
            click_btn(page, ['[data-testid="auth-submit-method"]', 'button[name="method"]'])

            # === 等待确认邮件 ===
            logger.info(f"[#{worker_id}] 等待确认邮件...")
            confirmation_link = None
            for _ in range(12):
                time.sleep(5)
                for m in mail.get_emails():
                    subj = m.get('subject', '').lower()
                    if any(kw in subj for kw in ['confirm', 'verify', 'nexos']):
                        content = m.get('text_content', '') + ' ' + m.get('html_content', '')
                        links = re.findall(r'https?://[^\s<>"]+nexos\.ai[^\s<>"]*', content, re.IGNORECASE)
                        if links:
                            confirmation_link = links[0].replace('&amp;', '&')
                            break
                if confirmation_link:
                    break

            if confirmation_link:
                page.goto(confirmation_link, timeout=60000)
                time.sleep(3)
                code = mail.wait_verification_code()
                if code:
                    fill_field(page, ["input[name='code']", "input[type='text']"], code)
                    time.sleep(1)
                    click_btn(page, [".inline-flex", "button:has-text('Continue')"])
                    time.sleep(3)
            else:
                logger.warning(f"[#{worker_id}] 未收到确认邮件")

            # === 登录 ===
            if 'login' not in page.url:
                page.goto("https://workspace.nexos.ai/authorization/login", timeout=60000)
                time.sleep(2)

            fill_field(page, ["input[name='identifier']", "input[type='email']"], email)
            fill_field(page, ["input[name='password']", "input[type='password']"], password)
            time.sleep(random.uniform(0.5, 1.5))
            solve_turnstile(page)
            click_btn(page, ["button[name='method']", "button:has-text('Sign in')"])
            time.sleep(5)

            # === 提取结果 ===
            chat_id = None
            m = re.search(r'/chat/([a-f0-9\-]+)', page.url)
            if m:
                chat_id = m.group(1)

            cookies = page.context.cookies()
            account = {
                "email": email,
                "password": password,
                "chat_id": chat_id,
                "cookies": '; '.join(f"{c['name']}={c['value']}" for c in cookies),
                "cookie_dict": {c['name']: c['value'] for c in cookies},
                "created_at": time.strftime("%Y-%m-%d %H:%M:%S"),
            }

            save_account(account)
            elapsed = time.time() - start_time
            logger.info(f"[#{worker_id}] 注册成功: {email} ({elapsed:.1f}s)")
            return account

    except Exception as e:
        logger.error(f"[#{worker_id}] 注册异常: {e}")
        return None


# ========== 主入口 ==========
def main():
    logger.info(f"启动注册: 总数={REGISTER_COUNT}, 并发={THREAD_COUNT}")

    if USE_PROXY:
        try:
            proxies = {"http": LOCAL_PROXY, "https": LOCAL_PROXY}
            r = requests.get("https://api.ipify.org?format=json", proxies=proxies, timeout=10)
            ip = r.json()['ip']
            logger.info(f"代理 IP: {ip}")
        except Exception as e:
            logger.warning(f"代理检测失败: {e}")

    success, fail = 0, 0

    with ThreadPoolExecutor(max_workers=THREAD_COUNT, thread_name_prefix="W") as pool:
        futures = {pool.submit(register_one, i): i for i in range(REGISTER_COUNT)}
        for future in as_completed(futures):
            wid = futures[future]
            try:
                if future.result():
                    success += 1
                else:
                    fail += 1
            except Exception as e:
                logger.error(f"[#{wid}] 线程异常: {e}")
                fail += 1

    logger.info(f"全部完成: 成功={success}, 失败={fail}")

    # 注册完成后自动同步最新账号到 nexos2api
    if success > 0:
        sync_to_nexos2api()


def sync_to_nexos2api():
    """调用 sync-account.js 将最新账号同步到 nexos2api"""
    sync_script = Path(__file__).parent / "2api" / "nexos2api" / "sync-account.js"
    if not sync_script.exists():
        logger.warning(f"同步脚本不存在: {sync_script}")
        return

    logger.info("正在同步账号到 nexos2api...")
    try:
        result = subprocess.run(
            ["node", str(sync_script)],
            cwd=str(sync_script.parent),
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=60,
        )
        if result.returncode == 0:
            logger.info(f"nexos2api 同步成功:\n{result.stdout}")
        else:
            logger.error(f"nexos2api 同步失败:\n{result.stderr}")
    except Exception as e:
        logger.error(f"nexos2api 同步异常: {e}")


if __name__ == "__main__":
    main()
