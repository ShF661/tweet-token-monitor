"""
Smart Money Scanner — monitors wallet addresses for token purchases.
Uses BSC RPC to detect DEX swap events.
"""

import asyncio
import logging
from typing import Callable, Coroutine, Any

import aiohttp

logger = logging.getLogger(__name__)

SCAN_INTERVAL_SECONDS = 30
PANCAKESWAP_V2_ROUTER = "0x10ED43C718714eb63d5aA57B78B54704E256024E"


async def _fetch_recent_txs(
    session: aiohttp.ClientSession, wallet: str, rpc_url: str
) -> list[dict]:
    """Fetch recent transactions for a wallet using eth_getLogs."""
    payload = {
        "jsonrpc": "2.0",
        "id": 1,
        "method": "eth_getLogs",
        "params": [{
            "fromBlock": "latest",
            "toBlock": "latest",
            "address": PANCAKESWAP_V2_ROUTER,
            "topics": [
                "0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822",  # Swap event
                None,
                f"0x000000000000000000000000{wallet[2:].lower()}"  # to address
            ]
        }]
    }
    try:
        async with session.post(rpc_url, json=payload, timeout=aiohttp.ClientTimeout(total=10)) as resp:
            if resp.status != 200:
                return []
            data = await resp.json()
            return data.get("result", [])
    except Exception as e:
        logger.error("RPC error for %s: %s", wallet, e)
        return []


async def monitor_wallet(
    wallet_address: str,
    wallet_name: str,
    on_buy: Callable[[dict], Coroutine[Any, Any, None]],
    stop_event: asyncio.Event,
    rpc_url: str,
) -> None:
    """Monitor a wallet for token purchases."""
    seen_txs: set[str] = set()
    logger.info("Smart money monitor started: %s (%s)", wallet_name, wallet_address)

    async with aiohttp.ClientSession() as session:
        while not stop_event.is_set():
            try:
                logs = await _fetch_recent_txs(session, wallet_address, rpc_url)
                for log in logs:
                    tx_hash = log.get("transactionHash", "")
                    if tx_hash and tx_hash not in seen_txs:
                        seen_txs.add(tx_hash)
                        token_address = log.get("address", "")
                        if token_address:
                            await on_buy({
                                "walletAddress": wallet_address,
                                "walletName": wallet_name,
                                "tokenAddress": token_address,
                                "txHash": tx_hash,
                                "timestamp": int(asyncio.get_event_loop().time() * 1000),
                            })
            except Exception as e:
                logger.error("Monitor error for %s: %s", wallet_name, e)

            await asyncio.sleep(SCAN_INTERVAL_SECONDS)

    logger.info("Smart money monitor stopped: %s", wallet_name)
