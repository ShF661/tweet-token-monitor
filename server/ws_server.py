"""
WebSocket server — pushes token alerts to Chrome extension,
receives account management commands.

Includes an HTTP health-check endpoint for cloud PaaS (Koyeb/Render).
"""

import asyncio
import http
import json
import logging
from typing import Any

import websockets
from websockets.server import ServerConnection

logger = logging.getLogger(__name__)


async def _health_check(path, request_headers):
    """Respond to HTTP health-check probes (GET /health or GET /).

    Returns an HTTP response tuple for non-WebSocket requests,
    or None to let the WebSocket handshake proceed normally.
    """
    if path in ("/health", "/healthz", "/"):
        # Only intercept plain HTTP GET (no Upgrade header)
        upgrade = request_headers.get("Upgrade", "").lower()
        if upgrade != "websocket":
            return (
                http.HTTPStatus.OK,
                [("Content-Type", "text/plain")],
                b"ok\n",
            )
    return None


class WebSocketServer:
    """Bidirectional WebSocket server for Chrome extension communication."""

    def __init__(
        self,
        port: int = 8765,
        on_add_account: Any = None,
        on_remove_account: Any = None,
    ):
        self.port = port
        self.on_add_account = on_add_account
        self.on_remove_account = on_remove_account
        self._clients: set[ServerConnection] = set()
        self._accounts: list[str] = []
        self._server = None

    def set_accounts(self, accounts: list[str]) -> None:
        self._accounts = list(accounts)

    async def _handle_client(self, websocket: ServerConnection) -> None:
        self._clients.add(websocket)
        client_addr = websocket.remote_address
        logger.info("Client connected: %s (total: %d)", client_addr, len(self._clients))

        # Send current status on connect
        await self._send_status(websocket)

        try:
            async for raw_msg in websocket:
                await self._handle_message(websocket, raw_msg)
        except websockets.ConnectionClosed:
            pass
        finally:
            self._clients.discard(websocket)
            logger.info("Client disconnected: %s (total: %d)", client_addr, len(self._clients))

    async def _handle_message(self, websocket: ServerConnection, raw_msg: str) -> None:
        try:
            msg = json.loads(raw_msg)
        except json.JSONDecodeError:
            return

        msg_type = msg.get("type", "")
        data = msg.get("data", {})

        if msg_type == "add_account":
            handle = data.get("handle", "").strip().lstrip("@")
            if handle and handle not in self._accounts:
                self._accounts.append(handle)
                logger.info("Account added: @%s", handle)
                if self.on_add_account:
                    await self.on_add_account(handle)
                await self._broadcast_status()

        elif msg_type == "remove_account":
            handle = data.get("handle", "").strip().lstrip("@")
            if handle in self._accounts:
                self._accounts.remove(handle)
                logger.info("Account removed: @%s", handle)
                if self.on_remove_account:
                    await self.on_remove_account(handle)
                await self._broadcast_status()

    async def _send_status(self, websocket: ServerConnection) -> None:
        msg = {
            "type": "status",
            "data": {
                "connected": True,
                "monitoringAccounts": list(self._accounts),
            },
        }
        try:
            await websocket.send(json.dumps(msg))
        except websockets.ConnectionClosed:
            pass

    async def _broadcast_status(self) -> None:
        for client in list(self._clients):
            await self._send_status(client)

    async def push_alert(self, tweet: dict, token_alert: dict) -> None:
        """Push a token alert to all connected clients."""
        msg = json.dumps({
            "type": "alert",
            "data": {
                "tweet": {
                    "author": tweet.get("username", ""),
                    "url": tweet.get("url", ""),
                    "content": tweet.get("text", ""),
                    "time": tweet.get("timestamp", 0),
                },
                "token": token_alert,
            },
        })
        disconnected = []
        for client in list(self._clients):
            try:
                await client.send(msg)
            except websockets.ConnectionClosed:
                disconnected.append(client)
        for client in disconnected:
            self._clients.discard(client)

    async def start(self) -> None:
        self._server = await websockets.serve(
            self._handle_client,
            "0.0.0.0",
            self.port,
            ping_interval=30,
            ping_timeout=10,
            process_request=_health_check,
        )
        logger.info("WebSocket server started on port %d", self.port)

    async def wait_closed(self) -> None:
        if self._server:
            await self._server.wait_closed()

    def stop(self) -> None:
        if self._server:
            self._server.close()
            logger.info("WebSocket server stopped")
