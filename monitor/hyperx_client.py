"""
HyperX Twitter monitor — simplified version for tweet-token-monitor.

Connects to HyperX WebSocket, detects new tweets from monitored accounts,
and triggers the Four.Meme token scanner.
"""

import asyncio
import json
import logging
import time
from datetime import datetime, timezone
from typing import Callable, Coroutine, Any

import aiohttp
import websockets

logger = logging.getLogger(__name__)

WS_BASE = "wss://data-api.hyperx.trade/twitter/ws"
REST_BASE = "https://data-api.hyperx.trade"

_INITIAL_BACKOFF = 1
_MAX_BACKOFF = 30


def _parse_timestamp_ms(value: Any) -> int | None:
    """Best-effort parse of HyperX tweet_time into epoch milliseconds."""
    if value in (None, ""):
        return None

    if isinstance(value, (int, float)):
        numeric = int(value)
        return numeric if numeric > 1_000_000_000_000 else numeric * 1000

    text = str(value).strip()
    if not text:
        return None

    if text.isdigit():
        numeric = int(text)
        return numeric if numeric > 1_000_000_000_000 else numeric * 1000

    try:
        numeric = int(float(text))
    except ValueError:
        numeric = None

    if numeric is not None:
        return numeric if numeric > 1_000_000_000_000 else numeric * 1000

    try:
        parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        return None

    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return int(parsed.timestamp() * 1000)


class HyperXMonitor:
    """Monitors celebrity tweets via HyperX WebSocket."""

    def __init__(
        self,
        accounts: list[str],
        on_tweet: Callable[[dict], Coroutine[Any, Any, None]],
    ):
        self.accounts = list(accounts)
        self.on_tweet = on_tweet
        self.running = False
        self._last_tweet_ids: dict[str, str] = {}
        self._ws = None

    def _build_ws_url(self) -> str:
        screen_names = ",".join(self.accounts)
        return f"{WS_BASE}?screen_names={screen_names}"

    @staticmethod
    def _parse_tweet(data: dict) -> dict | None:
        """Parse HyperX message into a simplified tweet dict."""
        tweet_id = str(data.get("tweet_id", ""))
        text = data.get("content") or ""
        username = data.get("screen_name", "")
        tweet_time = data.get("tweet_time", "")
        tweet_type = data.get("tweet_type", "tweet")

        source = data.get("source_tweet")
        if source:
            source_text = source.get("content") or ""
            if tweet_type == "repost" and source_text:
                text = source_text
            elif tweet_type == "quote" and source_text:
                text = f"{text}\n\n{source_text}"

        if not tweet_id or not text or not username:
            return None

        parsed_timestamp = _parse_timestamp_ms(tweet_time) or int(time.time() * 1000)

        return {
            "id": tweet_id,
            "text": text,
            "username": username,
            "url": f"https://x.com/{username}/status/{tweet_id}",
            "timestamp": parsed_timestamp,
            "tweet_type": tweet_type,
        }

    async def _fetch_baselines(self) -> None:
        """Fetch latest tweet ID per account to avoid triggering on old tweets."""
        async with aiohttp.ClientSession() as session:
            for username in self.accounts:
                try:
                    params = {"screen_name": username, "hours": 24, "page_size": 1}
                    async with session.get(
                        f"{REST_BASE}/twitter",
                        params=params,
                        timeout=aiohttp.ClientTimeout(total=15),
                    ) as resp:
                        if resp.status != 200:
                            continue
                        data = await resp.json()
                    items = data.get("items", [])
                    if items:
                        tid = str(items[0].get("tweet_id", ""))
                        if tid:
                            self._last_tweet_ids[username] = tid
                            logger.info("@%s baseline set: %s", username, tid)
                except Exception as e:
                    logger.warning("@%s baseline fetch error: %s", username, e)

    async def _ws_loop(self) -> None:
        backoff = _INITIAL_BACKOFF

        while self.running:
            ws_url = self._build_ws_url()
            try:
                logger.info("Connecting to HyperX: %s", ws_url)
                async with websockets.connect(
                    ws_url, open_timeout=15, ping_interval=30
                ) as ws:
                    self._ws = ws
                    backoff = _INITIAL_BACKOFF
                    logger.info(
                        "HyperX connected (monitoring %d accounts)",
                        len(self.accounts),
                    )

                    async for raw_msg in ws:
                        if not self.running:
                            break
                        await self._handle_message(raw_msg)

            except asyncio.CancelledError:
                break
            except Exception as e:
                logger.error("HyperX error: %s, retry in %ds", e, backoff)
                self._ws = None
                if self.running:
                    await asyncio.sleep(backoff)
                    backoff = min(backoff * 2, _MAX_BACKOFF)

    async def _handle_message(self, raw_msg: str) -> None:
        try:
            data = json.loads(raw_msg)
        except json.JSONDecodeError:
            return

        if data.get("type") in ("ping", "keepalive", "pong"):
            return

        tweet = self._parse_tweet(data)
        if not tweet:
            return

        username = tweet["username"]
        tweet_id = tweet["id"]

        # Skip known tweets
        if self._last_tweet_ids.get(username) == tweet_id:
            return

        # First tweet = baseline only
        if username not in self._last_tweet_ids:
            self._last_tweet_ids[username] = tweet_id
            logger.info("@%s first tweet recorded: %s...", username, tweet["text"][:50])
            return

        self._last_tweet_ids[username] = tweet_id
        logger.info("@%s NEW tweet: %s...", username, tweet["text"][:50])

        try:
            await self.on_tweet(tweet)
        except Exception as e:
            logger.error("on_tweet callback error: %s", e, exc_info=True)

    async def start(self) -> None:
        self.running = True
        logger.info("Starting HyperX monitor for: %s", self.accounts)
        await self._fetch_baselines()
        await self._ws_loop()

    def stop(self) -> None:
        self.running = False
        if self._ws:
            asyncio.ensure_future(self._ws.close())

    def update_accounts(self, accounts: list[str]) -> None:
        """Hot-reload account list by reconnecting WebSocket."""
        self.accounts = list(accounts)
        logger.info("Accounts updated: %s", accounts)
        if self._ws:
            asyncio.ensure_future(self._ws.close())
