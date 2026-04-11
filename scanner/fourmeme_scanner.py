"""
Four.Meme token scanner — scans for newly deployed tokens
and matches their social links against celebrity tweet URLs.
"""

import asyncio
import logging
from typing import Callable, Coroutine, Any

import aiohttp

logger = logging.getLogger(__name__)

SEARCH_URL = "https://four.meme/meme-api/v1/public/token/search"
DETAIL_URL = "https://four.meme/meme-api/v1/private/token/get/v2"

# Constants
SCAN_WINDOW_SECONDS = 420
SCAN_INTERVAL_SECONDS = 10
FOURMEME_PAGE_SIZE = 100
FOURMEME_PAGE_COUNT = 3
MAX_DETAIL_CONCURRENCY = 5
TIME_TOLERANCE_MS = 120_000


def _extract_tweet_id(tweet_url: str) -> str:
    """Extract numeric tweet ID from a tweet URL."""
    parts = tweet_url.rstrip("/").split("/")
    for i, part in enumerate(parts):
        if part == "status" and i + 1 < len(parts):
            return parts[i + 1].split("?")[0]
    return ""


def is_match(token_detail: dict, tweet_id: str, handles: list[str]) -> str | None:
    """Check if token's social links match the tweet. Returns matched field or None."""
    urls_to_check = {
        "twitterUrl": token_detail.get("twitterUrl", ""),
        "webUrl": token_detail.get("webUrl", ""),
    }
    for field, url in urls_to_check.items():
        if not url:
            continue
        if tweet_id and tweet_id in url:
            return field
        for handle in handles:
            if handle.lower() in url.lower():
                return field
    return None


async def _fetch_new_tokens(
    session: aiohttp.ClientSession, page_index: int
) -> list[dict]:
    """Fetch newest tokens from one Four.Meme search results page."""
    payload = {
        "pageIndex": page_index,
        "pageSize": FOURMEME_PAGE_SIZE,
        "type": "NEW",
        "listType": "ADV",
        "networkCode": "BSC",
    }
    try:
        async with session.post(
            SEARCH_URL,
            json=payload,
            timeout=aiohttp.ClientTimeout(total=10),
        ) as resp:
            if resp.status != 200:
                logger.warning(
                    "Four.Meme search API returned %d for page %d",
                    resp.status,
                    page_index,
                )
                return []
            data = await resp.json()
            return data.get("data", [])
    except Exception as e:
        logger.error("Four.Meme search API error on page %d: %s", page_index, e)
        return []


async def _fetch_token_detail(
    session: aiohttp.ClientSession, address: str
) -> dict | None:
    """Fetch token detail including social links."""
    try:
        async with session.get(
            DETAIL_URL,
            params={"address": address},
            timeout=aiohttp.ClientTimeout(total=10),
        ) as resp:
            if resp.status != 200:
                return None
            data = await resp.json()
            return data.get("data")
    except Exception as e:
        logger.warning("Four.Meme detail API error for %s: %s", address, e)
        return None


def _build_alert(detail: dict, match_field: str, tweet: dict) -> dict:
    """Build alert payload from token detail and tweet data."""
    price_info = detail.get("tokenPrice", {})
    create_time = detail.get("createDate", 0)
    tweet_time = tweet.get("timestamp", 0)

    deploy_delay = 0
    if create_time and tweet_time:
        delay_ms = int(create_time) - int(tweet_time)
        deploy_delay = max(0, delay_ms // 1000)

    return {
        "name": detail.get("name", ""),
        "symbol": detail.get("shortName", ""),
        "address": detail.get("address", "").lower(),
        "price": price_info.get("price", "0"),
        "marketCap": price_info.get("marketCap", "0"),
        "holderCount": price_info.get("holderCount", 0),
        "liquidity": price_info.get("liquidity", "0"),
        "tradingUsd": price_info.get("tradingUsd", "0"),
        "matchField": match_field,
        "matchValue": detail.get(match_field, ""),
        "deployDelay": deploy_delay,
        "tradeUrl": f"https://four.meme/token/{detail.get('address', '')}",
    }


async def run_scan(
    tweet: dict,
    handles: list[str],
    on_alert: Callable[[dict], Coroutine[Any, Any, None]],
) -> None:
    """Run a scan window after a tweet is detected.

    Args:
        tweet: Tweet data with keys: id, url, text, username, timestamp
        handles: Celebrity handle list for matching
        on_alert: Async callback invoked with alert payload when a match is found
    """
    tweet_id = _extract_tweet_id(tweet.get("url", ""))
    tweet_time = tweet.get("timestamp", 0)
    seen_addresses: set[str] = set()
    total_rounds = SCAN_WINDOW_SECONDS // SCAN_INTERVAL_SECONDS

    logger.info(
        "Starting scan for tweet %s (handles: %s, %d rounds)",
        tweet_id,
        handles,
        total_rounds,
    )

    async with aiohttp.ClientSession() as session:
        for round_num in range(1, total_rounds + 1):
            pages = await asyncio.gather(
                *[
                    _fetch_new_tokens(session, page_index)
                    for page_index in range(1, FOURMEME_PAGE_COUNT + 1)
                ]
            )

            tokens = []
            round_seen: set[str] = set()
            for page_tokens in pages:
                for token in page_tokens:
                    addr = (
                        token.get("tokenAddress", "")
                        or token.get("address", "")
                    ).lower()
                    if not addr or addr in round_seen:
                        continue
                    round_seen.add(addr)
                    tokens.append(token)

            # Filter: only tokens created after the tweet, and not yet seen
            new_tokens = []
            for t in tokens:
                addr = (t.get("tokenAddress", "") or t.get("address", "")).lower()
                create_date = t.get("createDate", 0)
                if not addr or addr in seen_addresses:
                    continue

                try:
                    create_date_ms = int(create_date)
                except (TypeError, ValueError):
                    continue

                if tweet_time and create_date_ms < int(tweet_time) - TIME_TOLERANCE_MS:
                    continue

                new_tokens.append(t)

            if new_tokens:
                # Fetch details concurrently with semaphore
                sem = asyncio.Semaphore(MAX_DETAIL_CONCURRENCY)

                async def fetch_with_sem(address: str):
                    async with sem:
                        return await _fetch_token_detail(session, address)

                addresses = [
                    (t.get("tokenAddress", "") or t.get("address", "")).lower()
                    for t in new_tokens
                ]
                details = await asyncio.gather(
                    *[fetch_with_sem(addr) for addr in addresses]
                )

                for addr, detail in zip(addresses, details):
                    seen_addresses.add(addr)
                    if not detail:
                        continue
                    match_field = is_match(detail, tweet_id, handles)
                    if match_field:
                        alert = _build_alert(detail, match_field, tweet)
                        logger.info(
                            "MATCH: %s (%s) via %s", alert["name"], addr, match_field
                        )
                        await on_alert(alert)

            if round_num < total_rounds:
                await asyncio.sleep(SCAN_INTERVAL_SECONDS)

    logger.info("Scan complete for tweet %s", tweet_id)
