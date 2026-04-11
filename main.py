"""
Tweet Token Monitor — main entry point.

Starts HyperX tweet monitor + WebSocket server for Chrome extension.
When a celebrity tweets, triggers Four.Meme and Flap.sh scanners to find matching tokens.
"""

import asyncio
import json
import logging
import os
import signal
import sys

from dotenv import load_dotenv

from monitor.hyperx_client import HyperXMonitor
from scanner.fourmeme_scanner import run_scan as fourmeme_scan
from scanner.flapsh_scanner import run_scan as flapsh_scan
from scanner.smart_money_scanner import monitor_wallet
from server.ws_server import WebSocketServer

LOG_FORMAT = "%(asctime)s [%(levelname)s] %(name)s: %(message)s"
CONFIG_PATH = "config.json"

logger = logging.getLogger("main")


def setup_logging() -> None:
    handlers = [logging.StreamHandler(sys.stdout)]
    # Only add file handler when running locally (not on cloud)
    if not os.environ.get("PORT"):
        handlers.append(logging.FileHandler("monitor.log", encoding="utf-8"))
    logging.basicConfig(level=logging.INFO, format=LOG_FORMAT, handlers=handlers)


def load_config() -> dict:
    # Cloud: prefer ACCOUNTS env var (comma-separated)
    env_accounts = os.environ.get("ACCOUNTS", "")
    if env_accounts:
        return {
            "accounts": [a.strip() for a in env_accounts.split(",") if a.strip()],
            "wallets": [],
            "ws_port": 8765,
            "bsc_rpc_url": os.environ.get("BSC_RPC_URL", "https://bsc-rpc.publicnode.com"),
        }
    if not os.path.exists(CONFIG_PATH):
        return {"accounts": [], "wallets": [], "ws_port": 8765}
    with open(CONFIG_PATH, "r", encoding="utf-8") as f:
        return json.load(f)


def save_config(config: dict) -> None:
    try:
        with open(CONFIG_PATH, "w", encoding="utf-8") as f:
            json.dump(config, f, indent=2, ensure_ascii=False)
    except OSError:
        # Read-only filesystem on cloud — config changes are in-memory only
        pass


async def main() -> None:
    load_dotenv()
    setup_logging()

    config = load_config()
    accounts = config.get("accounts", [])
    wallets = config.get("wallets", [])
    # Cloud PaaS (Koyeb/Render) sets PORT env var; fall back to config
    ws_port = int(os.environ.get("PORT", config.get("ws_port", 8765)))
    bsc_rpc_url = config.get("bsc_rpc_url", "https://bsc-rpc.publicnode.com")

    if not accounts:
        logger.warning("No accounts configured. Add via Chrome extension.")

    # --- WebSocket server ---
    ws_server = WebSocketServer(port=ws_port)
    ws_server.set_accounts(accounts)
    ws_server.set_wallets(wallets)

    # --- HyperX monitor ---
    monitor = None
    wallet_tasks = {}
    stop_event = asyncio.Event()

    async def on_tweet(tweet: dict) -> None:
        """Called when a new tweet is detected — starts token scans."""
        username = tweet.get("username", "")
        handles = [username]
        logger.info("Tweet detected from @%s, starting 3-min scan...", username)

        async def on_alert(token_alert: dict) -> None:
            await ws_server.push_alert(tweet, token_alert)

        # Run both scanners as independent tasks (one failing won't cancel the other)
        async def _safe_fourmeme():
            try:
                await fourmeme_scan(tweet, handles, on_alert)
            except Exception as e:
                logger.error(
                    "Four.Meme scan failed for @%s: %s", username, e, exc_info=True
                )

        async def _safe_flapsh():
            try:
                await flapsh_scan(tweet, handles, on_alert, rpc_url=bsc_rpc_url)
            except Exception as e:
                logger.error(
                    "Flap.sh scan failed for @%s: %s", username, e, exc_info=True
                )

        asyncio.create_task(_safe_fourmeme())
        asyncio.create_task(_safe_flapsh())

    async def on_add_account(handle: str) -> None:
        config["accounts"] = list(ws_server._accounts)
        save_config(config)
        if monitor:
            monitor.update_accounts(ws_server._accounts)

    async def on_remove_account(handle: str) -> None:
        config["accounts"] = list(ws_server._accounts)
        save_config(config)
        if monitor:
            monitor.update_accounts(ws_server._accounts)

    async def on_add_wallet(wallet: dict) -> None:
        config["wallets"] = list(ws_server._wallets)
        save_config(config)
        # Start monitoring this wallet
        task = asyncio.create_task(
            monitor_wallet(
                wallet["address"],
                wallet["name"],
                on_smart_money_buy,
                stop_event,
                bsc_rpc_url,
            )
        )
        wallet_tasks[wallet["address"]] = task

    async def on_remove_wallet(address: str) -> None:
        config["wallets"] = list(ws_server._wallets)
        save_config(config)
        # Stop monitoring this wallet
        if address in wallet_tasks:
            wallet_tasks[address].cancel()
            del wallet_tasks[address]

    async def on_smart_money_buy(buy_data: dict) -> None:
        """Called when smart money wallet buys a token."""
        logger.info(
            "Smart money buy: %s bought %s",
            buy_data["walletName"],
            buy_data["tokenAddress"],
        )
        await ws_server.push_smart_money_alert(
            {
                "address": buy_data["walletAddress"],
                "name": buy_data["walletName"],
            },
            {
                "address": buy_data["tokenAddress"],
                "txHash": buy_data["txHash"],
                "timestamp": buy_data["timestamp"],
            },
        )

    ws_server.on_add_account = on_add_account
    ws_server.on_remove_account = on_remove_account
    ws_server.on_add_wallet = on_add_wallet
    ws_server.on_remove_wallet = on_remove_wallet

    # Start WebSocket server
    await ws_server.start()

    # Start HyperX monitor if accounts configured
    if accounts:
        monitor = HyperXMonitor(accounts=accounts, on_tweet=on_tweet)
        monitor_task = asyncio.create_task(monitor.start())
    else:
        monitor_task = None

    # Start wallet monitors
    wallet_tasks = {}
    for wallet in wallets:
        task = asyncio.create_task(
            monitor_wallet(
                wallet["address"],
                wallet["name"],
                on_smart_money_buy,
                stop_event,
                bsc_rpc_url,
            )
        )
        wallet_tasks[wallet["address"]] = task

    # Graceful shutdown
    loop = asyncio.get_running_loop()

    def shutdown():
        logger.info("Shutting down...")
        stop_event.set()

    # Register signal handlers — Unix uses loop API, Windows uses signal module
    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, shutdown)
        except NotImplementedError:
            signal.signal(sig, lambda s, f: shutdown())

    # Windows: handle console close / logoff / shutdown events
    if sys.platform == "win32":
        try:
            signal.signal(signal.SIGBREAK, lambda s, f: shutdown())
        except (OSError, AttributeError):
            pass

    logger.info("Tweet Token Monitor running (port=%d, accounts=%s)", ws_port, accounts)

    try:
        await stop_event.wait()
    except KeyboardInterrupt:
        logger.info("KeyboardInterrupt received, shutting down...")
        pass
    finally:
        if monitor:
            monitor.stop()
        ws_server.stop()
        if monitor_task:
            monitor_task.cancel()
            try:
                await monitor_task
            except asyncio.CancelledError:
                pass
        await ws_server.wait_closed()
        logger.info("Shutdown complete.")


if __name__ == "__main__":
    asyncio.run(main())
