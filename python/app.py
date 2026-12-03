#!/usr/bin/env python3
"""
Xray-Sing — Hysteria2 (UDP) + VLESS-WS (TCP) on one public port.
"""

import base64
import concurrent.futures
import html
import json
import os
import re
import secrets
import shutil
import signal
import socket
import subprocess
import sys
import tarfile
import threading
import time
import urllib.parse
import urllib.request
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


def normalize_sub_path(raw_path: str) -> str:
    cleaned = str(raw_path or "").strip().strip("/")
    return cleaned if cleaned else "sub"


def default_data_dir() -> str:
    home = str(Path.home()) if str(Path.home()) else "/root"
    return str(Path(home) / ".cache" / "xray-sing")


def env_int(name: str, default: int) -> int:
    val = os.environ.get(name, "")
    try:
        return int(val.strip(), 10)
    except (ValueError, AttributeError):
        return default


def env_bool(name: str, default: bool) -> bool:
    val = os.environ.get(name)
    if val is None:
        return default
    return val.strip().lower() not in ("0", "false", "no", "off")


# ========== CONFIGURATION ==========
_public_port = env_int("SB_PORT", env_int("SERVER_PORT", env_int("PORT", 2705)))
_default_uuid = (os.environ.get("UUID") or "").strip() or str(uuid.uuid4())
_sub_path = normalize_sub_path(os.environ.get("SUB_PATH") or "sub")

CONFIG = {
    "UUID": _default_uuid,
    "FILE_PATH": (os.environ.get("FILE_PATH") or "").strip() or default_data_dir(),
    "SUB_PATH": _sub_path,
    "PORT": _public_port,
    "NAME": (os.environ.get("NAME") or "vless").strip(),

    "CFIP": (os.environ.get("CFIP") or "www.kick.com").strip(),
    "CFPORT": env_int("CFPORT", 443),

    "ENABLE_ARGO": env_bool("ENABLE_ARGO", True),
    "ARGO_DOMAIN": (os.environ.get("ARGO_DOMAIN") or "").strip(),
    "ARGO_AUTH": (os.environ.get("ARGO_AUTH") or "").strip(),
    "ARGO_PORT": env_int("ARGO_PORT", 8001),

    "SB_VERSION": (os.environ.get("SB_VERSION") or "1.11.15").strip(),
    "SB_NAME": (os.environ.get("SB_NAME") or "HY2").strip(),
    "SB_PORT": _public_port,
    "VLESS_LOCAL_PORT": env_int("VLESS_LOCAL_PORT", 12080),
    "SB_UUID": (os.environ.get("SB_UUID") or "").strip() or _default_uuid,
    "SB_SNI": (os.environ.get("SB_SNI") or "time.android.com").strip(),
    "SB_MASS_PROXY": (os.environ.get("SB_MASS_PROXY") or "https://www.gstatic.com").strip(),
    "SB_DOMAIN": (os.environ.get("SB_DOMAIN") or os.environ.get("DOMAIN") or "").strip(),
    "SB_HOST": (os.environ.get("SB_HOST") or "127.0.0.1").strip(),
    "SB_OBFS_PWD": (os.environ.get("SB_OBFS_PWD") or "").strip(),

    "WS_PATH": (os.environ.get("WS_PATH") or os.environ.get("SB_UUID") or _default_uuid).strip(),
    "VLESS_NAME": (os.environ.get("VLESS_NAME") or "VLESS-WS").strip(),

    "WEB_URL": (os.environ.get("WEB_URL") or "").strip(),
    "BOT_URL": (os.environ.get("BOT_URL") or "").strip(),
}

# ========== CONSTANTS ==========
COLORS = {
    "reset": "\033[0m",
    "bright": "\033[1m",
    "dim": "\033[2m",
    "red": "\033[31m",
    "green": "\033[32m",
    "yellow": "\033[33m",
    "blue": "\033[34m",
    "magenta": "\033[35m",
    "cyan": "\033[36m",
    "white": "\033[37m",
}


def detect_arch() -> str:
    machine = os.uname().machine.lower() if hasattr(os, "uname") else ""
    if any(k in machine for k in ("arm", "aarch64")):
        return "arm64"
    return "amd64"


ARCH = detect_arch()
TAR_NAME = f"sing-box-{CONFIG['SB_VERSION']}-linux-{ARCH}.tar.gz"
DOWNLOAD_URL = (os.environ.get("SB_URL") or "").strip() or (
    f"https://github.com/SagerNet/sing-box/releases/download/v{CONFIG['SB_VERSION']}/{TAR_NAME}"
)

_base = Path(CONFIG["FILE_PATH"])
PATHS = {
    "SB_BASE_DIR": str(_base / "sb"),
    "SB_CERT_DIR": str(_base / "sb" / "cert"),
    "SB_CERT_PATH": str(_base / "sb" / "cert" / "cert.pem"),
    "SB_KEY_PATH": str(_base / "sb" / "cert" / "key.pem"),
    "SB_JSON": str(_base / "sb" / "sb.json"),
    "SB_BIN": str(_base / "sb" / "sb"),
    "SB_LOG_FILE": str(_base / "sb" / "sb.log"),
    "X_CONFIG": str(_base / "config.json"),
    "BOOT_LOG": str(_base / "boot.log"),
}

STATE = {
    "x_links": [],
    "sbox_links": [],
    "vless_ws_links": [],
    "x_base64": "",
    "sbox_base64": "",
    "vless_ws_base64": "",
    "sb_process": None,
    "http_server": None,
}


# ========== LOGGER ==========
class Logger:
    quiet = env_bool("QUIET", False)

    @classmethod
    def info(cls, message: str) -> None:
        if not cls.quiet:
            print(f"{COLORS['cyan']}ℹ {message}{COLORS['reset']}", flush=True)

    @classmethod
    def success(cls, message: str) -> None:
        if not cls.quiet:
            print(f"{COLORS['green']}✅ {message}{COLORS['reset']}", flush=True)

    @classmethod
    def warning(cls, message: str) -> None:
        if not cls.quiet:
            print(f"{COLORS['yellow']}⚠ {message}{COLORS['reset']}", flush=True)

    @classmethod
    def error(cls, message: str) -> None:
        print(f"{COLORS['red']}❌ {message}{COLORS['reset']}", flush=True)

    @classmethod
    def step(cls, message: str) -> None:
        if not cls.quiet:
            print(f"{COLORS['blue']}➤ {message}{COLORS['reset']}", flush=True)

    @classmethod
    def header(cls, message: str) -> None:
        if not cls.quiet:
            line = "=" * 56
            print(
                f"\n{COLORS['bright']}{COLORS['magenta']}{line}{COLORS['reset']}\n"
                f"{COLORS['bright']}{COLORS['magenta']}  {message}{COLORS['reset']}\n"
                f"{COLORS['bright']}{COLORS['magenta']}{line}{COLORS['reset']}\n",
                flush=True,
            )

    @classmethod
    def config(cls, key: str, value) -> None:
        if not cls.quiet:
            print(f"  {COLORS['cyan']}{key}:{COLORS['reset']} {COLORS['yellow']}{value}{COLORS['reset']}", flush=True)

    @staticmethod
    def clear_console() -> None:
        try:
            sys.stdout.write("\033[2J\033[3J\033[H\033c")
            sys.stdout.flush()
        except Exception:
            pass
        print("\n" * 8, flush=True)


# ========== SYSTEM UTILITIES ==========
class SystemUtils:
    @staticmethod
    def get_available_space_mb(target_dir: str):
        try:
            p = Path(target_dir)
            check_path = str(p if p.exists() else p.parent)
            usage = shutil.disk_usage(check_path)
            return int(usage.free // (1024 * 1024))
        except Exception:
            return None

    @classmethod
    def has_enough_space(cls, target_dir: str, required_mb: int = 80) -> bool:
        avail = cls.get_available_space_mb(target_dir)
        if avail is None:
            return True
        return avail >= required_mb

    @staticmethod
    def _http_get_text(url: str, timeout: int = 6):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "curl/8.0"})
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                if 200 <= resp.status < 300:
                    return resp.read().decode("utf-8", errors="ignore").strip()
        except Exception:
            return None
        return None

    @classmethod
    def get_public_ip(cls):
        ip_re = re.compile(r"\b((25[0-5]|2[0-4]\d|1\d{2}|[1-9]?\d)(\.(?!$)|$)){4}\b")
        for url in (
            "https://ifconfig.co",
            "https://ifconfig.me/ip",
            "https://api.ipify.org",
            "https://ifconfig.io/ip",
        ):
            body = cls._http_get_text(url, timeout=6)
            if body:
                m = ip_re.search(body)
                if m:
                    return m.group(0)

        try:
            res = subprocess.run(
                ["dig", "+short", "myip.opendns.com", "@resolver1.opendns.com"],
                capture_output=True,
                text=True,
                timeout=6,
            )
            if res.returncode == 0 and res.stdout:
                m = ip_re.search(res.stdout.strip())
                if m:
                    return m.group(0)
        except Exception:
            pass

        return None

    @classmethod
    def get_isp_info(cls) -> str:
        def sanitize(s: str) -> str:
            cleaned = re.sub(r"[^\w.\-]+", "_", str(s or ""))
            cleaned = re.sub(r"_+", "_", cleaned).strip("_")
            return cleaned[:48] or "UNKNOWN"

        raw_cf = cls._http_get_text("https://speed.cloudflare.com/meta", timeout=6)
        if raw_cf:
            try:
                j = json.loads(raw_cf)
                org = j.get("asOrganization") or j.get("asn") or j.get("clientAsn") or ""
                city = j.get("city") or j.get("colo") or ""
                label = "-".join(filter(None, [org, city]))
                if label:
                    return sanitize(label)
            except Exception:
                pass

        raw_ipinfo = cls._http_get_text("https://ipinfo.io/json", timeout=6)
        if raw_ipinfo:
            try:
                j = json.loads(raw_ipinfo)
                label = "-".join(filter(None, [j.get("org"), j.get("city") or j.get("country")]))
                if label:
                    return sanitize(label)
            except Exception:
                pass

        raw_ipapi = cls._http_get_text(
            "http://ip-api.com/json/?fields=status,isp,org,as,city,country", timeout=6
        )
        if raw_ipapi:
            try:
                j = json.loads(raw_ipapi)
                if j.get("status") == "success":
                    isp = j.get("isp") or j.get("org") or j.get("as")
                    label = "-".join(filter(None, [isp, j.get("city") or j.get("country")]))
                    if label:
                        return sanitize(label)
            except Exception:
                pass

        return "UNKNOWN"

    @staticmethod
    def ensure_directory(dir_path: str) -> None:
        p = Path(dir_path)
        if not p.exists():
            p.mkdir(parents=True, exist_ok=True)
            Logger.success(f"Directory created: {dir_path}")

    @classmethod
    def download_file(cls, file_name: str, file_url: str) -> str:
        file_path = Path(CONFIG["FILE_PATH"]) / file_name
        min_size = 500 * 1024 if file_name in ("web", "bot") else 1024

        try:
            if file_path.exists() and file_path.stat().st_size >= min_size:
                os.chmod(file_path, 0o755)
                Logger.info(f"Already present, skip download: {file_name}")
                return file_name
        except Exception:
            pass

        if not cls.has_enough_space(CONFIG["FILE_PATH"], 50):
            raise RuntimeError(f"Download error {file_name}: insufficient disk space in {CONFIG['FILE_PATH']}")

        try:
            req = urllib.request.Request(file_url, headers={"User-Agent": "Mozilla/5.0"})
            with urllib.request.urlopen(req, timeout=30) as resp, open(file_path, "wb") as out:
                while True:
                    chunk = resp.read(65536)
                    if not chunk:
                        break
                    out.write(chunk)
            os.chmod(file_path, 0o755)
            Logger.success(f"Downloaded: {file_name}")
            return file_name
        except Exception as exc:
            try:
                if file_path.exists():
                    file_path.unlink()
            except Exception:
                pass
            raise RuntimeError(f"Download error {file_name}: {exc}") from exc

    @staticmethod
    def apply_system_optimizations() -> None:
        Logger.step("Applying system optimizations for maximum performance...")
        optimizations = [
            "sysctl -w net.core.rmem_max=268435456",
            "sysctl -w net.core.wmem_max=268435456",
            'sysctl -w net.ipv4.tcp_rmem="4096 87380 268435456"',
            'sysctl -w net.ipv4.tcp_wmem="4096 16384 268435456"',
            "sysctl -w net.core.netdev_max_backlog=100000",
            "sysctl -w net.core.somaxconn=65535",
            "sysctl -w net.ipv4.tcp_max_syn_backlog=65535",
            "sysctl -w net.ipv4.tcp_congestion_control=bbr",
            "sysctl -w net.ipv4.tcp_fastopen=3",
            "sysctl -w net.core.default_qdisc=fq_codel",
            "sysctl -w fs.file-max=2097152",
            "sysctl -w fs.nr_open=2097152",
            'sysctl -w net.ipv4.tcp_mem="786432 2097152 3145728"',
            'sysctl -w net.ipv4.udp_mem="786432 2097152 3145728"',
            "sysctl -w net.ipv4.tcp_slow_start_after_idle=0",
            "sysctl -w net.ipv4.tcp_tw_reuse=1",
            "sysctl -w net.ipv4.tcp_fin_timeout=30",
            "sysctl -w net.ipv4.tcp_keepalive_time=1200",
            "sysctl -w net.ipv4.tcp_keepalive_intvl=30",
            "sysctl -w net.ipv4.tcp_keepalive_probes=3",
        ]
        applied = 0
        for cmd in optimizations:
            res = subprocess.run(cmd, shell=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            if res.returncode == 0:
                applied += 1
        if applied > 0:
            Logger.success(f"Applied {applied} system optimizations")
        else:
            Logger.warning("Could not apply system optimizations (root privileges required)")


# ========== SB MANAGER (Hysteria2 + VLESS-WS) ==========
class SbManager:
    @staticmethod
    def get_server_host() -> str:
        if CONFIG["SB_DOMAIN"]:
            Logger.info(f"Using domain: {CONFIG['SB_DOMAIN']}")
            return CONFIG["SB_DOMAIN"]

        public_ip = SystemUtils.get_public_ip()
        if public_ip:
            Logger.info(f"Using public IP: {public_ip}")
            return public_ip

        Logger.warning(f"Using fallback host: {CONFIG['SB_HOST']}")
        return CONFIG["SB_HOST"]

    @staticmethod
    def ensure_certificates():
        SystemUtils.ensure_directory(PATHS["SB_CERT_DIR"])

        ext_cert = os.environ.get("EXTERNAL_CERT", "").strip()
        ext_key = os.environ.get("EXTERNAL_KEY", "").strip()
        if ext_cert and ext_key and Path(ext_cert).exists() and Path(ext_key).exists():
            Logger.info("Using external TLS certificates")
            return ext_cert, ext_key

        cert_p = Path(PATHS["SB_CERT_PATH"])
        key_p = Path(PATHS["SB_KEY_PATH"])
        if not cert_p.exists() or not key_p.exists():
            Logger.step("Generating self-signed TLS certificate")
            res = subprocess.run(
                [
                    "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
                    "-subj", f"/CN={CONFIG['SB_SNI']}",
                    "-keyout", str(key_p),
                    "-out", str(cert_p),
                    "-days", "365",
                ],
                capture_output=True,
                text=True,
            )
            if res.returncode != 0:
                Logger.error("Failed to generate TLS certificate")
                return None, None
            Logger.success("TLS certificate generated")

        return str(cert_p), str(key_p)

    @staticmethod
    def ensure_binary() -> bool:
        bin_p = Path(PATHS["SB_BIN"])
        if bin_p.exists():
            return True

        if not SystemUtils.has_enough_space(PATHS["SB_BASE_DIR"], 60):
            Logger.error(f"Insufficient disk space in {PATHS['SB_BASE_DIR']} to download sb")
            return False

        SystemUtils.ensure_directory(PATHS["SB_BASE_DIR"])
        Logger.step(f"Downloading sb ({ARCH})")

        tar_path = Path(PATHS["SB_BASE_DIR"]) / TAR_NAME
        try:
            req = urllib.request.Request(DOWNLOAD_URL, headers={"User-Agent": "Mozilla/5.0"})
            with urllib.request.urlopen(req, timeout=60) as resp, open(tar_path, "wb") as out:
                while True:
                    chunk = resp.read(65536)
                    if not chunk:
                        break
                    out.write(chunk)
        except Exception as exc:
            try:
                if tar_path.exists():
                    tar_path.unlink()
            except Exception:
                pass
            Logger.error(f"Failed to download sb: {exc}")
            return False

        extracted_dir = Path(PATHS["SB_BASE_DIR"]) / f"sing-box-{CONFIG['SB_VERSION']}-linux-{ARCH}"
        try:
            with tarfile.open(tar_path, "r:gz") as tf:
                tf.extractall(path=PATHS["SB_BASE_DIR"], filter="data" if sys.version_info >= (3, 12) else None)
        except Exception as exc:
            try:
                if tar_path.exists():
                    tar_path.unlink()
            except Exception:
                pass
            Logger.error(f"Failed to extract sb archive: {exc}")
            return False

        extracted_bin = extracted_dir / "sing-box"
        if extracted_bin.exists():
            shutil.move(str(extracted_bin), str(bin_p))
            os.chmod(bin_p, 0o755)
            try:
                if tar_path.exists():
                    tar_path.unlink()
                if extracted_dir.exists():
                    shutil.rmtree(extracted_dir, ignore_errors=True)
            except Exception:
                pass
            Logger.success("sb installed successfully")
            return True

        Logger.error("sb binary not found in archive")
        return False

    @staticmethod
    def write_configuration(cert: str, key: str) -> None:
        Logger.step("Creating sb configuration (Hysteria2 + VLESS-WS)")
        ws_path = CONFIG["WS_PATH"] if CONFIG["WS_PATH"].startswith("/") else f"/{CONFIG['WS_PATH']}"

        config = {
            "log": {"level": "info", "timestamp": True},
            "inbounds": [
                {
                    "type": "hysteria2",
                    "tag": "hy2-in",
                    "listen": "::",
                    "listen_port": CONFIG["SB_PORT"],
                    "users": [{"password": CONFIG["SB_UUID"]}],
                    "tls": {
                        "enabled": True,
                        "server_name": CONFIG["SB_SNI"],
                        "alpn": ["h3"],
                        "certificate_path": cert,
                        "key_path": key,
                    },
                    "obfs": {
                        "type": "salamander",
                        "password": CONFIG["SB_OBFS_PWD"],
                    },
                    "masquerade": {
                        "type": "proxy",
                        "url": CONFIG["SB_MASS_PROXY"],
                        "rewrite_host": True,
                    },
                    "ignore_client_bandwidth": False,
                    "up_mbps": 100,
                    "down_mbps": 100,
                },
                {
                    "type": "vless",
                    "tag": "vless-ws-in",
                    "listen": "127.0.0.1",
                    "listen_port": CONFIG["VLESS_LOCAL_PORT"],
                    "users": [{"uuid": CONFIG["SB_UUID"], "flow": ""}],
                    "tls": {"enabled": False},
                    "transport": {
                        "type": "ws",
                        "path": ws_path,
                        "max_early_data": 2560,
                        "early_data_header_name": "Sec-WebSocket-Protocol",
                    },
                },
            ],
            "outbounds": [
                {"type": "direct", "tag": "direct"},
                {"type": "block", "tag": "block"},
            ],
        }

        with open(PATHS["SB_JSON"], "w", encoding="utf-8") as f:
            json.dump(config, f, indent=2)
        Logger.success(
            f"sb config: HY2 UDP :{CONFIG['SB_PORT']} + VLESS-WS 127.0.0.1:{CONFIG['VLESS_LOCAL_PORT']}"
        )

    @staticmethod
    def start():
        Logger.step("Starting sb...")
        bin_p = Path(PATHS["SB_BIN"])
        if not bin_p.exists():
            Logger.error("sb binary not found")
            return None

        check = subprocess.run(
            [str(bin_p), "check", "-c", PATHS["SB_JSON"]],
            capture_output=True,
            text=True,
        )
        if check.returncode != 0:
            Logger.error(f"sb configuration error: {check.stderr}")
            return None

        Logger.success("sb configuration validated")
        log_f = open(PATHS["SB_LOG_FILE"], "a", encoding="utf-8")
        try:
            proc = subprocess.Popen(
                [str(bin_p), "run", "-c", PATHS["SB_JSON"]],
                stdin=subprocess.DEVNULL,
                stdout=log_f,
                stderr=log_f,
            )
        except Exception as exc:
            log_f.close()
            Logger.error(f"Failed to start sb: {exc}")
            return None

        time.sleep(2)
        if proc.poll() is None:
            Logger.success("sb started successfully")
        else:
            Logger.error(f"sb exited immediately with code {proc.returncode}")
        return proc

    @classmethod
    def initialize(cls):
        Logger.header("SB CONFIGURATION")
        Logger.config("Node Name", CONFIG["SB_NAME"])
        Logger.config("Public port", CONFIG["SB_PORT"])
        Logger.config("VLESS local", CONFIG["VLESS_LOCAL_PORT"])
        Logger.config("UUID", CONFIG["SB_UUID"])
        Logger.config("SNI (HY2)", CONFIG["SB_SNI"])
        Logger.config("WS Path", CONFIG["WS_PATH"] if CONFIG["WS_PATH"].startswith("/") else f"/{CONFIG['WS_PATH']}")
        Logger.config("Domain", CONFIG["SB_DOMAIN"] or "Not set")
        Logger.config("Fallback Host", CONFIG["SB_HOST"])
        Logger.config("Version", CONFIG["SB_VERSION"])
        Logger.config("Architecture", ARCH)

        cert, key = cls.ensure_certificates()
        if not cert or not key:
            Logger.error("Certificate setup failed, skipping sb")
            return None

        if not cls.ensure_binary():
            Logger.error("Binary download failed, skipping sb")
            return None

        cls.write_configuration(cert, key)
        return cls.start()

    @classmethod
    def generate_links(cls) -> None:
        isp = SystemUtils.get_isp_info()
        server_host = cls.get_server_host()
        insecure = "0" if os.environ.get("EXTERNAL_CERT") else "1"

        hy2_url = (
            f"hysteria2://{CONFIG['SB_UUID']}@{server_host}:{CONFIG['SB_PORT']}/"
            f"?sni={CONFIG['SB_SNI']}&obfs=salamander&obfs-password={CONFIG['SB_OBFS_PWD']}"
            f"&insecure={insecure}#{CONFIG['SB_NAME']}-{isp}"
        )
        ws_path_link = CONFIG["WS_PATH"].lstrip("/")
        vless_ws_url = (
            f"vless://{CONFIG['SB_UUID']}@{server_host}:{CONFIG['SB_PORT']}"
            f"?encryption=none&security=none&type=ws&path={urllib.parse.quote(ws_path_link, safe='')}"
            f"#{CONFIG['VLESS_NAME']}-{isp}"
        )

        STATE["sbox_links"] = [hy2_url]
        STATE["vless_ws_links"] = [vless_ws_url]
        STATE["sbox_base64"] = base64.b64encode(hy2_url.encode("utf-8")).decode("ascii")
        STATE["vless_ws_base64"] = base64.b64encode(vless_ws_url.encode("utf-8")).decode("ascii")


# ========== X MANAGER ==========
class XManager:
    @staticmethod
    def create_configuration() -> None:
        Logger.step("Creating X configuration")
        config = {
            "log": {"access": "/dev/null", "error": "/dev/null", "loglevel": "none"},
            "inbounds": [
                {
                    "port": CONFIG["ARGO_PORT"],
                    "protocol": "vless",
                    "settings": {
                        "clients": [{"id": CONFIG["UUID"], "flow": "xtls-rprx-vision"}],
                        "decryption": "none",
                        "fallbacks": [
                            {"dest": 3001},
                            {"path": "/vless-argo", "dest": 3002},
                        ],
                    },
                    "streamSettings": {"network": "tcp"},
                },
                {
                    "port": 3001,
                    "listen": "127.0.0.1",
                    "protocol": "vless",
                    "settings": {"clients": [{"id": CONFIG["UUID"]}], "decryption": "none"},
                    "streamSettings": {
                        "network": "ws",
                        "security": "none",
                        "wsSettings": {"path": "/vless-argo"},
                    },
                },
                {
                    "port": 3002,
                    "listen": "127.0.0.1",
                    "protocol": "vless",
                    "settings": {"clients": [{"id": CONFIG["UUID"], "level": 0}], "decryption": "none"},
                    "streamSettings": {
                        "network": "ws",
                        "security": "none",
                        "wsSettings": {"path": "/vless-argo"},
                    },
                    "sniffing": {
                        "enabled": True,
                        "destOverride": ["http", "tls", "quic"],
                        "metadataOnly": False,
                    },
                },
            ],
            "dns": {"servers": ["https+local://8.8.8.8/dns-query"]},
            "outbounds": [
                {"protocol": "freedom", "tag": "direct"},
                {"protocol": "blackhole", "tag": "block"},
            ],
        }
        with open(PATHS["X_CONFIG"], "w", encoding="utf-8") as f:
            json.dump(config, f, indent=2)
        Logger.success("X configuration created")

    @staticmethod
    def get_system_architecture() -> str:
        return "arm" if ARCH == "arm64" else "amd"

    @classmethod
    def get_files_for_architecture(cls, architecture: str):
        is_arm = architecture == "arm"
        web_default = "https://arm64.ssss.nyc.mn/web" if is_arm else "https://amd64.ssss.nyc.mn/web"
        bot_default = "https://arm64.ssss.nyc.mn/2go" if is_arm else "https://amd64.ssss.nyc.mn/2go"
        return [
            {"file_name": "web", "file_url": CONFIG["WEB_URL"] or web_default},
            {"file_name": "bot", "file_url": CONFIG["BOT_URL"] or bot_default},
        ]

    @staticmethod
    def purge_bad_binary(file_name: str, min_bytes: int = 1024 * 500) -> None:
        p = Path(CONFIG["FILE_PATH"]) / file_name
        try:
            if p.exists() and p.stat().st_size < min_bytes:
                p.unlink()
                Logger.warning(f"Removed incomplete binary: {file_name}")
        except Exception:
            pass

    @classmethod
    def download_and_run(cls) -> None:
        architecture = cls.get_system_architecture()
        files_to_download = cls.get_files_for_architecture(architecture)

        cls.purge_bad_binary("web")
        cls.purge_bad_binary("bot")

        if not SystemUtils.has_enough_space(CONFIG["FILE_PATH"], 80):
            Logger.warning(f"Insufficient disk space in {CONFIG['FILE_PATH']} for Argo/X — skipping download")
            return

        Logger.step(f"Downloading files for {architecture} architecture")
        try:
            with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
                futures = [
                    pool.submit(SystemUtils.download_file, item["file_name"], item["file_url"])
                    for item in files_to_download
                ]
                for fut in concurrent.futures.as_completed(futures):
                    fut.result()
            Logger.success("All files downloaded successfully")
        except Exception as exc:
            Logger.warning(f"X components download failed: {exc}")
            Logger.warning("Continuing without Argo/X — Hysteria2 and VLESS-WS remain available")

        for name in ("web", "bot"):
            fp = Path(CONFIG["FILE_PATH"]) / name
            if fp.exists():
                try:
                    os.chmod(fp, 0o755)
                except Exception:
                    pass

        for name in ("web", "bot"):
            subprocess.run(
                f'pkill -f "{CONFIG["FILE_PATH"]}/{name}" 2>/dev/null || true',
                shell=True,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )

        web_bin = Path(CONFIG["FILE_PATH"]) / "web"
        if web_bin.exists():
            cls.start_x_core()
            time.sleep(2.5)
        else:
            Logger.warning("X core binary missing — skipping X server")
            return

        bot_bin = Path(CONFIG["FILE_PATH"]) / "bot"
        if bot_bin.exists():
            cls.start_cloudflared()
        else:
            Logger.warning("Cloudflared binary missing — skipping Argo tunnel")

    @staticmethod
    def start_x_core() -> None:
        web_path = str(Path(CONFIG["FILE_PATH"]) / "web")
        cmd = f'nohup "{web_path}" -c "{PATHS["X_CONFIG"]}" >/dev/null 2>&1 &'
        try:
            subprocess.Popen(cmd, shell=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            Logger.success("X core started")
        except Exception as exc:
            Logger.error(f"Failed to start X core: {exc}")

    @staticmethod
    def start_cloudflared() -> None:
        bot_path = str(Path(CONFIG["FILE_PATH"]) / "bot")
        if not Path(bot_path).exists():
            return

        try:
            Path(PATHS["BOOT_LOG"]).write_text("", encoding="utf-8")
        except Exception:
            pass

        auth = CONFIG["ARGO_AUTH"]
        if re.match(r"^[A-Za-z0-9=]{120,250}$", auth):
            args = f"tunnel --edge-ip-version auto --no-autoupdate --protocol http2 run --token {auth}"
        elif "TunnelSecret" in auth:
            args = f'tunnel --edge-ip-version auto --config "{CONFIG["FILE_PATH"]}/tunnel.yml" run'
        else:
            args = (
                f"tunnel --edge-ip-version auto --no-autoupdate --protocol http2 "
                f'--logfile "{PATHS["BOOT_LOG"]}" --loglevel info --url http://127.0.0.1:{CONFIG["ARGO_PORT"]}'
            )

        cmd = f'nohup "{bot_path}" {args} >> "{PATHS["BOOT_LOG"]}" 2>&1 &'
        try:
            subprocess.Popen(cmd, shell=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            Logger.success("Cloudflared tunnel started")
        except Exception as exc:
            Logger.error(f"Failed to start Cloudflared: {exc}")

    @staticmethod
    def parse_argo_domain_from_log(content: str):
        if not content:
            return None
        matches = re.findall(r"(?:https?://)?([a-z0-9-]+\.trycloudflare\.com)", content, flags=re.IGNORECASE)
        last = None
        for m in matches:
            host = m.lower()
            if host not in ("fallback.trycloudflare.com", "trycloudflare.com"):
                last = host
        return last

    @classmethod
    def wait_for_argo_domain(cls, timeout_sec: float = 45.0, interval_sec: float = 2.0):
        deadline = time.monotonic() + timeout_sec
        boot_p = Path(PATHS["BOOT_LOG"])
        while time.monotonic() < deadline:
            try:
                if boot_p.exists():
                    domain = cls.parse_argo_domain_from_log(boot_p.read_text(encoding="utf-8", errors="ignore"))
                    if domain:
                        return domain
            except Exception:
                pass
            time.sleep(interval_sec)
        return None

    @classmethod
    def extract_domains(cls):
        has_web = (Path(CONFIG["FILE_PATH"]) / "web").exists()
        has_bot = (Path(CONFIG["FILE_PATH"]) / "bot").exists()
        if not has_web or not has_bot:
            Logger.warning("Argo skipped: required binaries (web/bot) are missing")
            STATE["x_links"] = []
            STATE["x_base64"] = ""
            return None

        if CONFIG["ARGO_AUTH"] and CONFIG["ARGO_DOMAIN"]:
            Logger.config("ARGO_DOMAIN", CONFIG["ARGO_DOMAIN"])
            cls.generate_links(CONFIG["ARGO_DOMAIN"])
            return CONFIG["ARGO_DOMAIN"]

        if CONFIG["ARGO_AUTH"] and not CONFIG["ARGO_DOMAIN"]:
            Logger.warning("ARGO_AUTH set without ARGO_DOMAIN — cannot build Argo link host")
            STATE["x_links"] = []
            STATE["x_base64"] = ""
            return None

        Logger.step("Waiting for Cloudflare quick tunnel domain...")
        argo_domain = cls.wait_for_argo_domain(45.0, 2.0)
        if not argo_domain:
            Logger.warning("Argo domain not found in log — skipping Argo link")
            STATE["x_links"] = []
            STATE["x_base64"] = ""
            return None

        Logger.config("Argo Domain", argo_domain)
        cls.generate_links(argo_domain)
        return argo_domain

    @staticmethod
    def generate_links(argo_domain: str) -> None:
        isp = SystemUtils.get_isp_info()
        time.sleep(2)
        vless_link = (
            f"vless://{CONFIG['UUID']}@{CONFIG['CFIP']}:{CONFIG['CFPORT']}"
            f"?encryption=none&security=tls&sni={argo_domain}&type=ws&host={argo_domain}"
            f"&path=%2Fvless-argo%3Fed%3D2560#{CONFIG['NAME']}-{isp}"
        )
        STATE["x_links"] = [vless_link]
        STATE["x_base64"] = base64.b64encode(vless_link.encode("utf-8")).decode("ascii")


# ========== HTTP + WS PROXY SERVER ==========
class ReusableThreadingHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True


class PanelRequestHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt: str, *args) -> None:
        return

    def _is_upgrade_request(self) -> bool:
        upgrade = (self.headers.get("Upgrade") or "").strip().lower()
        connection = (self.headers.get("Connection") or "").lower()
        return upgrade == "websocket" and "upgrade" in connection

    def _handle_ws_upgrade(self) -> None:
        ws_norm = (CONFIG["WS_PATH"] if CONFIG["WS_PATH"].startswith("/") else f"/{CONFIG['WS_PATH']}").rstrip("/") or "/"
        raw_path = urllib.parse.urlsplit(self.path).path.rstrip("/") or "/"
        try:
            decoded_path = urllib.parse.unquote(raw_path)
        except Exception:
            decoded_path = raw_path

        if raw_path not in (ws_norm, ws_norm + "/") and decoded_path != ws_norm:
            try:
                self.connection.sendall(b"HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n")
            except Exception:
                pass
            try:
                self.connection.close()
            except Exception:
                pass
            return

        upstream = socket.create_connection(("127.0.0.1", CONFIG["VLESS_LOCAL_PORT"]), timeout=10)
        try:
            lines = [f"{self.command} {self.path} {self.request_version}"]
            for k, v in self.headers.items():
                lines.append(f"{k}: {v}")
            payload = ("\r\n".join(lines) + "\r\n\r\n").encode("latin-1", errors="replace")
            upstream.sendall(payload)

            client_sock = self.connection

            def pump(src: socket.socket, dst: socket.socket) -> None:
                try:
                    while True:
                        data = src.recv(65536)
                        if not data:
                            break
                        dst.sendall(data)
                except Exception:
                    pass
                finally:
                    try:
                        dst.shutdown(socket.SHUT_WR)
                    except Exception:
                        pass

            t1 = threading.Thread(target=pump, args=(client_sock, upstream), daemon=True)
            t2 = threading.Thread(target=pump, args=(upstream, client_sock), daemon=True)
            t1.start()
            t2.start()
            t1.join()
            t2.join()
        finally:
            try:
                upstream.close()
            except Exception:
                pass
            try:
                self.connection.close()
            except Exception:
                pass

    def do_GET(self) -> None:
        if self._is_upgrade_request():
            self._handle_ws_upgrade()
            return

        req_path = urllib.parse.urlsplit(self.path).path.rstrip("/") or "/"
        allowed_path = f"/{CONFIG['SUB_PATH']}"

        if req_path != allowed_path:
            body = b"Not Found"
            self.send_response(404)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(body)
            return

        page = HtmlBuilder.generate_html(
            list(STATE["x_links"]),
            list(STATE["sbox_links"]),
            list(STATE["vless_ws_links"]),
            STATE["x_base64"],
            STATE["sbox_base64"],
            STATE["vless_ws_base64"],
        ).encode("utf-8")

        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(page)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(page)


class HtmlBuilder:
    @staticmethod
    def esc(text: str) -> str:
        return html.escape(text or "", quote=True)

    @classmethod
    def generate_protocol_card(cls, card_id: str, title: str, subtitle: str, icon: str, accent: str, badges, links, b64: str) -> str:
        link = links[0] if links else ""
        badges_html = "".join(
            f'<span class="badge{" accent" if i == 0 else ""}">{cls.esc(b)}</span>'
            for i, b in enumerate(badges or [])
        )
        arg_link = cls.esc(json.dumps(link))
        arg_b64 = cls.esc(json.dumps(b64 or ""))

        link_actions = (
            f"""
            <button class="btn btn-primary" type="button" onclick="copyText({arg_link}, this)">
              <i class="fas fa-copy"></i> Copy link
            </button>
            <button class="btn btn-ghost" type="button" onclick="copyText({arg_b64}, this)" {"" if b64 else "disabled"}>
              <i class="fas fa-code"></i> Copy Base64
            </button>
            """
            if link
            else '<span class="card-sub">Waiting for generation…</span>'
        )

        b64_block = (
            f"""
            <div class="base64-wrap">
              <button class="base64-toggle" type="button" onclick="toggleBase64('b64-{cls.esc(card_id)}')">
                <span><i class="fas fa-chevron-down"></i> Show Base64 / subscription</span>
              </button>
              <div class="base64-panel" id="b64-{cls.esc(card_id)}">
                <code>{cls.esc(b64)}</code>
                <button class="btn btn-ghost" type="button" onclick="copyText({arg_b64}, this)">
                  <i class="fas fa-copy"></i> Copy Base64
                </button>
              </div>
            </div>
            """
            if b64
            else ""
        )

        return f"""
<article class="card {cls.esc(accent)}">
  <div class="card-head">
    <div class="card-icon"><i class="fas {cls.esc(icon)}"></i></div>
    <div>
      <div class="card-title">{cls.esc(title)}</div>
      <div class="card-sub">{cls.esc(subtitle)}</div>
    </div>
  </div>
  <div class="badges">{badges_html}</div>
  <div>
    <div class="section-label">Connection link</div>
    <div class="link-box">
      <div class="link-text">{cls.esc(link) if link else "Not available"}</div>
      <div class="link-actions">{link_actions}</div>
    </div>
  </div>
  {b64_block}
</article>
"""

    @classmethod
    def generate_html(cls, x_links, sbox_links, vless_ws_links, x_b64, sbox_b64, vless_ws_b64) -> str:
        cards = []
        if sbox_links:
            cards.append(cls.generate_protocol_card(
                "hy2", "Hysteria2", "High-speed UDP · Brutal congestion control",
                "fa-rocket", "hy2", ["UDP", "QUIC", f"Port {CONFIG['SB_PORT']}"], sbox_links, sbox_b64
            ))
        if vless_ws_links:
            cards.append(cls.generate_protocol_card(
                "vless", "VLESS-WS", "WebSocket over TCP · same public port",
                "fa-network-wired", "vless", ["TCP", "WebSocket", "No TLS"], vless_ws_links, vless_ws_b64
            ))
        if x_links:
            cards.append(cls.generate_protocol_card(
                "argo", "VLESS Argo", "Cloudflare Tunnel · CDN edge",
                "fa-cloud", "argo", ["TLS", "CDN", "Argo"], x_links, x_b64
            ))

        active_count = len(cards)
        plural = "" if active_count == 1 else "s"
        body_cards = "".join(cards) if cards else '<div class="empty">No links generated yet. Wait a moment and refresh.</div>'

        return f"""<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="theme-color" content="#0b0f19">
<title>Xray-Sing · Nodes</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500&display=swap" rel="stylesheet">
<link href="https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.5.1/css/all.min.css" rel="stylesheet">
<style>{cls.get_styles()}</style>
</head>
<body>
<div class="bg-glow"></div>
<div class="wrap">
  <header class="hero">
    <div class="hero-top">
      <div class="logo">
        <span class="logo-mark"><i class="fas fa-shield-halved"></i></span>
        <div>
          <h1>Xray-Sing</h1>
          <p class="tagline">Multi-protocol edge node</p>
        </div>
      </div>
      <div class="status-pill online">
        <span class="dot"></span> Online · {active_count} protocol{plural}
      </div>
    </div>
    <p class="hero-desc">Copy a link into your client (v2rayN, Streisand, Hiddify, NekoBox…). Hysteria2 and VLESS-WS share public port <strong>{CONFIG['SB_PORT']}</strong>.</p>
  </header>
  <main class="grid">{body_cards}</main>
  <footer class="footer">
    <span>Port <code>{CONFIG['SB_PORT']}</code></span>
    <span class="sep">·</span>
    <span>HY2 UDP + VLESS TCP</span>
    <span class="sep">·</span>
    <span>Xray-Sing</span>
  </footer>
</div>
<div class="toast" id="toast"><i class="fas fa-check"></i> <span id="toast-text">Copied</span></div>
<script>{cls.get_script()}</script>
</body>
</html>"""

    @staticmethod
    def get_styles() -> str:
        return """
:root {
  --bg: #0b0f19; --surface: #121826; --surface2: #1a2234;
  --border: rgba(255,255,255,0.08); --border-hover: rgba(99,102,241,0.45);
  --text: #e8edf7; --muted: #8b95a8; --primary: #6366f1; --primary2: #818cf8;
  --hy2: #22d3ee; --vless: #a78bfa; --argo: #34d399; --ok: #10b981;
  --radius: 16px; --shadow: 0 20px 50px rgba(0,0,0,0.35);
  --font: 'Inter', system-ui, -apple-system, sans-serif;
  --mono: 'JetBrains Mono', ui-monospace, monospace;
}
* { margin: 0; padding: 0; box-sizing: border-box; }
body { font-family: var(--font); background: var(--bg); color: var(--text); min-height: 100vh; line-height: 1.55; }
.bg-glow {
  position: fixed; inset: 0; pointer-events: none; z-index: 0;
  background: radial-gradient(ellipse 80% 50% at 20% -10%, rgba(99,102,241,0.18), transparent 50%),
              radial-gradient(ellipse 60% 40% at 90% 10%, rgba(34,211,238,0.1), transparent 45%);
}
.wrap { position: relative; z-index: 1; max-width: 1100px; margin: 0 auto; padding: 2rem 1.25rem 3rem; }
.hero { margin-bottom: 2rem; }
.hero-top { display: flex; align-items: center; justify-content: space-between; gap: 1rem; flex-wrap: wrap; margin-bottom: 1rem; }
.logo { display: flex; align-items: center; gap: 0.9rem; }
.logo-mark {
  width: 48px; height: 48px; border-radius: 14px; display: grid; place-items: center;
  background: linear-gradient(135deg, #6366f1, #22d3ee); font-size: 1.25rem; color: #fff;
}
.logo h1 { font-size: 1.5rem; font-weight: 700; }
.tagline { color: var(--muted); font-size: 0.85rem; }
.status-pill {
  display: inline-flex; align-items: center; gap: 0.45rem; padding: 0.4rem 0.85rem;
  border-radius: 999px; font-size: 0.8rem; font-weight: 600;
  background: rgba(16,185,129,0.12); color: var(--ok); border: 1px solid rgba(16,185,129,0.25);
}
.status-pill .dot { width: 7px; height: 7px; border-radius: 50%; background: var(--ok); }
.hero-desc { color: var(--muted); font-size: 0.95rem; max-width: 42rem; }
.hero-desc strong { color: var(--text); }
.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 1.25rem; }
.empty { grid-column: 1 / -1; text-align: center; padding: 3rem; color: var(--muted); background: var(--surface); border: 1px dashed var(--border); border-radius: var(--radius); }
.card { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); padding: 1.35rem; box-shadow: var(--shadow); display: flex; flex-direction: column; gap: 1rem; }
.card:hover { border-color: var(--border-hover); }
.card-head { display: flex; align-items: flex-start; gap: 0.9rem; }
.card-icon { width: 44px; height: 44px; border-radius: 12px; display: grid; place-items: center; font-size: 1.1rem; flex-shrink: 0; }
.card.hy2 .card-icon { background: rgba(34,211,238,0.12); color: var(--hy2); }
.card.vless .card-icon { background: rgba(167,139,250,0.12); color: var(--vless); }
.card.argo .card-icon { background: rgba(52,211,153,0.12); color: var(--argo); }
.card-title { font-size: 1.15rem; font-weight: 650; }
.card-sub { color: var(--muted); font-size: 0.82rem; margin-top: 0.15rem; }
.badges { display: flex; flex-wrap: wrap; gap: 0.4rem; }
.badge { font-size: 0.7rem; font-weight: 600; padding: 0.2rem 0.55rem; border-radius: 6px; background: var(--surface2); color: var(--muted); border: 1px solid var(--border); }
.card.hy2 .badge.accent { color: var(--hy2); border-color: rgba(34,211,238,0.3); background: rgba(34,211,238,0.08); }
.card.vless .badge.accent { color: var(--vless); border-color: rgba(167,139,250,0.3); background: rgba(167,139,250,0.08); }
.card.argo .badge.accent { color: var(--argo); border-color: rgba(52,211,153,0.3); background: rgba(52,211,153,0.08); }
.section-label { font-size: 0.72rem; font-weight: 600; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); margin-bottom: 0.5rem; }
.link-box { background: var(--surface2); border: 1px solid var(--border); border-radius: 12px; padding: 0.85rem; }
.link-text { font-family: var(--mono); font-size: 0.72rem; line-height: 1.5; word-break: break-all; color: #c5d0e6; max-height: 4.5em; overflow: hidden; margin-bottom: 0.75rem; }
.link-actions { display: flex; gap: 0.5rem; flex-wrap: wrap; }
.btn { appearance: none; border: none; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; gap: 0.4rem; font-family: var(--font); font-size: 0.82rem; font-weight: 600; padding: 0.55rem 0.9rem; border-radius: 10px; }
.btn-primary { background: var(--primary); color: #fff; }
.btn-primary:hover { background: var(--primary2); }
.btn-ghost { background: transparent; color: var(--muted); border: 1px solid var(--border); }
.btn-ghost:hover { color: var(--text); background: rgba(255,255,255,0.04); }
.btn.copied { background: var(--ok) !important; color: #fff !important; }
.base64-toggle { width: 100%; justify-content: space-between; background: transparent; border: 1px solid var(--border); color: var(--muted); border-radius: 10px; padding: 0.55rem 0.85rem; font-size: 0.8rem; font-weight: 600; cursor: pointer; display: flex; align-items: center; gap: 0.5rem; }
.base64-panel { display: none; margin-top: 0.6rem; background: #0a0e16; border: 1px solid var(--border); border-radius: 10px; padding: 0.75rem; }
.base64-panel.open { display: block; }
.base64-panel code { font-family: var(--mono); font-size: 0.68rem; word-break: break-all; color: #9aa8c2; display: block; margin-bottom: 0.65rem; }
.footer { margin-top: 2.5rem; text-align: center; color: var(--muted); font-size: 0.8rem; display: flex; align-items: center; justify-content: center; gap: 0.35rem; }
.footer code { font-family: var(--mono); background: var(--surface2); padding: 0.1rem 0.4rem; border-radius: 4px; color: var(--text); }
.toast { position: fixed; bottom: 1.5rem; left: 50%; transform: translateX(-50%) translateY(120%); background: #0f172a; color: #fff; border: 1px solid rgba(16,185,129,0.4); padding: 0.75rem 1.25rem; border-radius: 12px; display: flex; align-items: center; gap: 0.5rem; font-size: 0.9rem; font-weight: 600; opacity: 0; transition: transform 0.25s ease, opacity 0.25s ease; z-index: 1000; pointer-events: none; }
.toast.show { transform: translateX(-50%) translateY(0); opacity: 1; }
.toast i { color: var(--ok); }
"""

    @staticmethod
    def get_script() -> str:
        return """
function copyText(text, btn) {
  const done = () => {
    const toast = document.getElementById('toast');
    const t = document.getElementById('toast-text');
    if (t) t.textContent = 'Copied to clipboard';
    toast.classList.add('show');
    setTimeout(() => toast.classList.remove('show'), 1800);
    if (btn) {
      const prev = btn.innerHTML;
      btn.classList.add('copied');
      btn.innerHTML = '<i class="fas fa-check"></i> Copied';
      setTimeout(() => { btn.classList.remove('copied'); btn.innerHTML = prev; }, 1600);
    }
  };
  if (navigator.clipboard && window.isSecureContext) {
    navigator.clipboard.writeText(text).then(done).catch(() => fallback(text, done));
  } else {
    fallback(text, done);
  }
}
function fallback(text, done) {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.cssText = 'position:fixed;opacity:0;left:-9999px';
  document.body.appendChild(ta);
  ta.select();
  try { document.execCommand('copy'); done(); } catch (e) {}
  document.body.removeChild(ta);
}
function toggleBase64(id) {
  const el = document.getElementById(id);
  if (!el) return;
  el.classList.toggle('open');
}
"""


# ========== APPLICATION ==========
class Application:
    @staticmethod
    def initialize() -> None:
        SystemUtils.ensure_directory(CONFIG["FILE_PATH"])
        SystemUtils.ensure_directory(PATHS["SB_BASE_DIR"])

        uuid_file = Path(CONFIG["FILE_PATH"]) / "uuid.txt"
        if not os.environ.get("UUID") and not os.environ.get("SB_UUID"):
            try:
                if uuid_file.exists():
                    saved = uuid_file.read_text(encoding="utf-8").strip()
                    if saved:
                        CONFIG["UUID"] = saved
                        CONFIG["SB_UUID"] = saved
                        if not os.environ.get("WS_PATH"):
                            CONFIG["WS_PATH"] = saved
                else:
                    uuid_file.write_text(CONFIG["UUID"], encoding="utf-8")
            except Exception:
                pass

        obfs_file = Path(CONFIG["FILE_PATH"]) / "obfs.txt"
        if CONFIG["SB_OBFS_PWD"]:
            try:
                obfs_file.write_text(CONFIG["SB_OBFS_PWD"], encoding="utf-8")
            except Exception:
                pass
        else:
            try:
                if obfs_file.exists():
                    CONFIG["SB_OBFS_PWD"] = obfs_file.read_text(encoding="utf-8").strip()
            except Exception:
                pass
            if not CONFIG["SB_OBFS_PWD"]:
                CONFIG["SB_OBFS_PWD"] = secrets.token_hex(16)
                try:
                    obfs_file.write_text(CONFIG["SB_OBFS_PWD"], encoding="utf-8")
                except Exception:
                    pass

    @staticmethod
    def start_http_server() -> None:
        server = ReusableThreadingHTTPServer(("0.0.0.0", CONFIG["PORT"]), PanelRequestHandler)
        STATE["http_server"] = server
        t = threading.Thread(target=server.serve_forever, daemon=True)
        t.start()
        Logger.success(f"HTTP panel + WS proxy on 0.0.0.0:{CONFIG['PORT']}")
        Logger.info(f"Open: http://YOUR_IP:{CONFIG['PORT']}/{CONFIG['SUB_PATH']}")

    @classmethod
    def run(cls) -> None:
        Logger.header("Xray-Sing starting (Python 3)")
        cls.initialize()
        Logger.success(f"Data directory: {CONFIG['FILE_PATH']}")
        Logger.info(f"Public port: {CONFIG['PORT']}  |  Argo: {'on' if CONFIG['ENABLE_ARGO'] else 'off'}")

        if env_bool("ENABLE_SYSCTL", False):
            SystemUtils.apply_system_optimizations()

        Logger.step("[1/3] Starting sing-box (Hysteria2 + VLESS-WS)...")
        STATE["sb_process"] = SbManager.initialize()
        if STATE["sb_process"]:
            SbManager.generate_links()
            Logger.success("sing-box is running")
        else:
            Logger.error("sing-box failed to start")

        Logger.step("[2/3] Starting HTTP panel + WS proxy...")
        cls.start_http_server()
        Logger.success(f"Panel ready on port {CONFIG['PORT']}")

        if CONFIG["ENABLE_ARGO"]:
            Logger.step("[3/3] Starting Xray + Cloudflare Argo...")
            XManager.create_configuration()
            XManager.download_and_run()
            time.sleep(3)
            XManager.extract_domains()
            if STATE["x_links"]:
                Logger.success("Argo tunnel is ready")
            else:
                Logger.warning("Argo link not ready (check boot.log)")
        else:
            Logger.info("[3/3] Argo disabled (ENABLE_ARGO=0)")

        cls.print_all_links()

        try:
            while True:
                time.sleep(1)
        except KeyboardInterrupt:
            shutdown()

    @staticmethod
    def print_all_links() -> None:
        host = SbManager.get_server_host()
        web_url = f"http://{host}:{CONFIG['PORT']}/{CONFIG['SUB_PATH']}"

        print("", flush=True)
        Logger.header("READY")
        print(f"{COLORS['bright']}{COLORS['green']}  All services are running{COLORS['reset']}\n", flush=True)
        print(f"{COLORS['bright']}  Web panel{COLORS['reset']}\n  {COLORS['yellow']}{web_url}{COLORS['reset']}\n", flush=True)

        if STATE["sbox_links"]:
            print(f"{COLORS['bright']}  Hysteria2{COLORS['reset']}", flush=True)
            for link in STATE["sbox_links"]:
                print(f"  {COLORS['white']}{link}{COLORS['reset']}", flush=True)
            print("", flush=True)

        if STATE["vless_ws_links"]:
            print(f"{COLORS['bright']}  VLESS-WS{COLORS['reset']}", flush=True)
            for link in STATE["vless_ws_links"]:
                print(f"  {COLORS['white']}{link}{COLORS['reset']}", flush=True)
            print("", flush=True)

        if CONFIG["ENABLE_ARGO"] and STATE["x_links"]:
            print(f"{COLORS['bright']}  VLESS Argo{COLORS['reset']}", flush=True)
            for link in STATE["x_links"]:
                print(f"  {COLORS['white']}{link}{COLORS['reset']}", flush=True)
            print("", flush=True)

        links_file = Path(CONFIG["FILE_PATH"]) / "links.txt"
        print(f"{COLORS['dim']}  Links also saved to: {links_file}{COLORS['reset']}", flush=True)
        print(f"{COLORS['dim']}  Console will clear in 3 minutes...{COLORS['reset']}", flush=True)
        print(f"{COLORS['bright']}{COLORS['cyan']}{'━' * 56}{COLORS['reset']}\n", flush=True)

        try:
            lines = [
                f"Web: {web_url}",
                "",
                "=== Hysteria2 ===",
                *STATE["sbox_links"],
                "",
                "=== VLESS-WS ===",
                *STATE["vless_ws_links"],
            ]
            if CONFIG["ENABLE_ARGO"] and STATE["x_links"]:
                lines.extend(["", "=== X/Argo ===", *STATE["x_links"]])
            links_file.write_text("\n".join(lines) + "\n", encoding="utf-8")
        except Exception:
            pass

        timer = threading.Timer(180.0, Logger.clear_console)
        timer.daemon = True
        timer.start()


def shutdown(signum=None, frame=None) -> None:
    proc = STATE.get("sb_process")
    if proc and proc.poll() is None:
        try:
            proc.terminate()
            proc.wait(timeout=3)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass
    srv = STATE.get("http_server")
    if srv:
        try:
            srv.shutdown()
            srv.server_close()
        except Exception:
            pass
    sys.exit(130 if signum == signal.SIGINT else 0)


if __name__ == "__main__":
    signal.signal(signal.SIGINT, shutdown)
    signal.signal(signal.SIGTERM, shutdown)
    try:
        Application.run()
    except Exception as exc:
        Logger.error(f"Application failed to start: {exc}")
        sys.exit(1)
