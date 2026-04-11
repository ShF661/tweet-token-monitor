"""
Flap.sh token scanner — monitors TokenCreated events from the Flap.sh
portal contract on BSC and matches token social links against celebrity tweets.

Token discovery: BSC RPC eth_getLogs (no API key needed)
Metadata: IPFS gateways (social links: twitter, website)
"""

import asyncio
import json as _json
import logging
import os
import re
from typing import Callable, Coroutine, Any

import aiohttp

logger = logging.getLogger(__name__)

# Flap.sh portal contract on BSC
PORTAL_ADDRESS = "0xe2ce6ab80874fa9fa2aae65d277dd6b8e65c9de0"

# keccak256("TokenCreated(uint256,address,uint256,address,string,string,string)")
TOKEN_CREATED_TOPIC = (
    "0x504e7f360b2e5fe33cbaaae4c593bc55305328341bf79009e43e0e3b7f699603"
)

# BSC RPC endpoint (official dataseed endpoints don't support eth_getLogs)
DEFAULT_BSC_RPC = "https://bsc-rpc.publicnode.com"

# IPFS gateways, tried in order
IPFS_GATEWAYS = [
    "https://gateway.pinata.cloud/ipfs/",
    "https://cloudflare-ipfs.com/ipfs/",
    "https://ipfs.io/ipfs/",
    "https://dweb.link/ipfs/",
]

# Constants
SCAN_WINDOW_SECONDS = 420
SCAN_INTERVAL_SECONDS = 10
MAX_DETAIL_CONCURRENCY = 5
# Buffer blocks before tweet (~3 minutes at 3s/block)
BLOCK_BUFFER = 60
TIME_TOLERANCE_SECONDS = 120
# Max IPFS response size (64 KB)
MAX_IPFS_BYTES = 64 * 1024

_BSC_ADDR_RE = re.compile(r"^0x[0-9a-fA-F]{40}$")


# ─── ABI Decoding ───


def _abi_decode_token_created(hex_data: str) -> dict | None:
    """Decode TokenCreated event data (no indexed params, all in data field).

    Event: TokenCreated(uint256 ts, address creator, uint256 nonce,
                        address token, string name, string symbol, string meta)

    Returns dict with keys: ts, creator, nonce, token_address, name, symbol, meta_cid
    """
    try:
        raw = bytes.fromhex(hex_data[2:] if hex_data.startswith("0x") else hex_data)

        # 7 fixed 32-byte slots minimum
        if len(raw) < 7 * 32:
            logger.warning("ABI decode: data too short (%d bytes)", len(raw))
            return None

        def read_uint256(offset: int) -> int:
            return int.from_bytes(raw[offset : offset + 32], "big")

        def read_address(offset: int) -> str:
            return "0x" + raw[offset + 12 : offset + 32].hex()

        def read_string(offset: int) -> str:
            str_offset = read_uint256(offset)
            if str_offset + 32 > len(raw):
                raise ValueError(f"string offset {str_offset} out of range")
            length = read_uint256(str_offset)
            end = str_offset + 32 + length
            if end > len(raw):
                raise ValueError(f"string data end {end} out of range")
            return raw[str_offset + 32 : end].decode("utf-8", errors="replace")

        token_address = read_address(96)
        if not _BSC_ADDR_RE.match(token_address):
            logger.warning("ABI decode: invalid token address %s", token_address)
            return None

        return {
            "ts": read_uint256(0),
            "creator": read_address(32),
            "nonce": read_uint256(64),
            "token_address": token_address,
            "name": read_string(128),
            "symbol": read_string(160),
            "meta_cid": read_string(192),
        }
    except Exception as e:
        logger.warning("ABI decode error: %s", e)
        return None


# ─── RPC Functions ───


async def _get_block_number(
    session: aiohttp.ClientSession, rpc_url: str
) -> int | None:
    """Get current BSC block number."""
    try:
        async with session.post(
            rpc_url,
            json={"jsonrpc": "2.0", "method": "eth_blockNumber", "params": [], "id": 1},
            timeout=aiohttp.ClientTimeout(total=10),
        ) as resp:
            if resp.status != 200:
                logger.warning("BSC RPC eth_blockNumber returned %d", resp.status)
                return None
            data = await resp.json()
            return int(data["result"], 16)
    except Exception as e:
        logger.error("BSC RPC eth_blockNumber error: %s", e)
        return None


async def _fetch_logs(
    session: aiohttp.ClientSession,
    rpc_url: str,
    from_block: int,
    to_block: int,
) -> list[dict]:
    """Fetch TokenCreated event logs from BSC RPC."""
    try:
        async with session.post(
            rpc_url,
            json={
                "jsonrpc": "2.0",
                "method": "eth_getLogs",
                "params": [
                    {
                        "address": PORTAL_ADDRESS,
                        "topics": [TOKEN_CREATED_TOPIC],
                        "fromBlock": hex(from_block),
                        "toBlock": hex(to_block),
                    }
                ],
                "id": 2,
            },
            timeout=aiohttp.ClientTimeout(total=15),
        ) as resp:
            if resp.status != 200:
                logger.warning("BSC RPC eth_getLogs returned %d", resp.status)
                return []
            data = await resp.json()
            if "error" in data:
                logger.warning("BSC RPC eth_getLogs error: %s", data["error"])
                return []
            return data.get("result", [])
    except Exception as e:
        logger.error("BSC RPC eth_getLogs error: %s", e)
        return []


# ─── IPFS Functions ───


async def _fetch_ipfs_metadata(
    session: aiohttp.ClientSession, cid: str
) -> dict | None:
    """Fetch token metadata JSON from IPFS, trying multiple gateways."""
    if not cid or not (cid.startswith("Qm") or cid.startswith("baf")):
        return None

    for gateway in IPFS_GATEWAYS:
        try:
            async with session.get(
                f"{gateway}{cid}",
                timeout=aiohttp.ClientTimeout(total=10),
            ) as resp:
                if resp.status != 200:
                    continue
                raw_bytes = await resp.read()
                if len(raw_bytes) > MAX_IPFS_BYTES:
                    logger.warning("IPFS response too large for CID %s", cid)
                    return None
                data = _json.loads(raw_bytes)
                if not isinstance(data, dict):
                    continue
                return _sanitize_metadata(data)
        except Exception:
            continue

    logger.debug("IPFS fetch failed for CID %s (all gateways)", cid)
    return None


# ─── Helpers ───


def _to_epoch_seconds(ts: int) -> int:
    """Normalize a timestamp that may be in ms or s to seconds."""
    return ts // 1000 if ts > 1_000_000_000_000 else ts


def _sanitize_metadata(raw: dict) -> dict:
    """Return a copy with string fields length-bounded."""
    return {
        "name": str(raw.get("name", ""))[:100],
        "symbol": str(raw.get("symbol", ""))[:30],
        "twitter": str(raw.get("twitter", ""))[:500],
        "website": str(raw.get("website", ""))[:500],
        "telegram": str(raw.get("telegram", ""))[:500],
    }


# ─── Matching ───


def _extract_tweet_id(tweet_url: str) -> str:
    """Extract numeric tweet ID from a tweet URL."""
    parts = tweet_url.rstrip("/").split("/")
    for i, part in enumerate(parts):
        if part == "status" and i + 1 < len(parts):
            return parts[i + 1].split("?")[0]
    return ""


def is_match(
    metadata: dict, tweet_id: str, handles: list[str]
) -> str | None:
    """Check if IPFS metadata social links match the tweet.

    Returns matched field name or None.
    """
    urls_to_check = {
        "twitter": metadata.get("twitter", ""),
        "website": metadata.get("website", ""),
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


# ─── Alert Builder ───


def _build_alert(
    token_address: str,
    event_data: dict,
    metadata: dict,
    match_field: str,
    tweet: dict,
) -> dict:
    """Build alert payload from decoded event and IPFS metadata."""
    # Prefer IPFS metadata for name/symbol (event data may have encoding issues)
    name = metadata.get("name", "") or event_data.get("name", "")
    symbol = metadata.get("symbol", "") or event_data.get("symbol", "")

    create_time_s = event_data.get("ts", 0)
    tweet_time_s = _to_epoch_seconds(tweet.get("timestamp", 0))

    deploy_delay = 0
    if create_time_s and tweet_time_s:
        deploy_delay = max(0, create_time_s - tweet_time_s)

    addr = token_address.lower()
    return {
        "name": name,
        "symbol": symbol,
        "address": addr,
        "price": "0",
        "marketCap": "0",
        "holderCount": 0,
        "liquidity": "0",
        "tradingUsd": "0",
        "matchField": match_field,
        "matchValue": metadata.get(match_field, ""),
        "deployDelay": deploy_delay,
        "tradeUrl": f"https://beta.flap.sh/token/{addr}",
    }


# ─── Main Scan Loop ───


async def run_scan(
    tweet: dict,
    handles: list[str],
    on_alert: Callable[[dict], Coroutine[Any, Any, None]],
    rpc_url: str | None = None,
) -> None:
    """Run a 3-minute scan window for Flap.sh tokens after a tweet is detected.

    Args:
        tweet: Tweet data with keys: id, url, text, username, timestamp
        handles: Celebrity handle list for matching
        on_alert: Async callback invoked with alert payload when a match is found
        rpc_url: Optional BSC RPC endpoint URL
    """
    rpc = rpc_url or os.environ.get("BSC_RPC_URL", DEFAULT_BSC_RPC)
    tweet_id = _extract_tweet_id(tweet.get("url", ""))
    seen_addresses: set[str] = set()
    total_rounds = SCAN_WINDOW_SECONDS // SCAN_INTERVAL_SECONDS

    logger.info(
        "[Flap.sh] Starting scan for tweet %s (handles: %s, %d rounds)",
        tweet_id,
        handles,
        total_rounds,
    )

    async with aiohttp.ClientSession() as session:
        # Get starting block (with buffer before tweet)
        current_block = await _get_block_number(session, rpc)
        if current_block is None:
            logger.error("[Flap.sh] Cannot get block number, aborting scan")
            return

        from_block = current_block - BLOCK_BUFFER

        for round_num in range(1, total_rounds + 1):
            # Get current block for to_block
            to_block = await _get_block_number(session, rpc)
            if to_block is None:
                if round_num < total_rounds:
                    await asyncio.sleep(SCAN_INTERVAL_SECONDS)
                continue

            if from_block > to_block:
                if round_num < total_rounds:
                    await asyncio.sleep(SCAN_INTERVAL_SECONDS)
                continue

            # Fetch TokenCreated event logs
            logs = await _fetch_logs(session, rpc, from_block, to_block)

            # Decode and filter new tokens
            new_tokens = []
            tweet_time_s = _to_epoch_seconds(tweet.get("timestamp", 0))
            for log in logs:
                decoded = _abi_decode_token_created(log.get("data", ""))
                if not decoded:
                    continue
                addr = decoded["token_address"].lower()
                if addr in seen_addresses:
                    continue
                # Allow a small timing cushion so a delayed tweet event
                # doesn't discard a legitimate matching launch.
                if tweet_time_s and decoded["ts"] < tweet_time_s - TIME_TOLERANCE_SECONDS:
                    continue
                new_tokens.append((addr, decoded))

            if new_tokens:
                # Mark all seen BEFORE launching concurrent tasks (avoid race)
                for addr, _ in new_tokens:
                    seen_addresses.add(addr)

                # Fetch IPFS metadata concurrently
                sem = asyncio.Semaphore(MAX_DETAIL_CONCURRENCY)

                async def fetch_and_match(addr: str, event_data: dict):
                    async with sem:
                        cid = event_data.get("meta_cid", "")
                        metadata = await _fetch_ipfs_metadata(session, cid)
                        if not metadata:
                            return
                        match_field = is_match(metadata, tweet_id, handles)
                        if match_field:
                            alert = _build_alert(
                                addr, event_data, metadata, match_field, tweet
                            )
                            logger.info(
                                "[Flap.sh] MATCH: %s (%s) via %s",
                                alert["name"] or alert["symbol"],
                                addr,
                                match_field,
                            )
                            await on_alert(alert)

                await asyncio.gather(
                    *[fetch_and_match(addr, data) for addr, data in new_tokens],
                    return_exceptions=True,
                )

            # Advance from_block for next round
            from_block = to_block + 1

            if round_num < total_rounds:
                await asyncio.sleep(SCAN_INTERVAL_SECONDS)

    logger.info("[Flap.sh] Scan complete for tweet %s", tweet_id)
