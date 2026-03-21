# Tweet Token Monitor

Real-time celebrity tweet monitoring + BSC token scanner.

Monitors Twitter accounts via HyperX, scans Four.Meme and Flap.sh for matching tokens, pushes alerts to Chrome extension via WebSocket.

## One-Click Cloud Deploy

[![Deploy to Koyeb](https://www.koyeb.com/static/images/deploy/button.svg)](https://app.koyeb.com/deploy?type=git&repository=github.com/ShF661/tweet-token-monitor&branch=main&name=tweet-monitor&builder=dockerfile&env[ACCOUNTS]=cz_binance%2Cheyibinance%2Celonmusk%2Cbinance&env[BSC_RPC_URL]=https%3A%2F%2Fbsc-rpc.publicnode.com)

After deploy, your Chrome extension connects to: `wss://<app-name>-<your-koyeb-id>.koyeb.app`

## Local Development

```bash
pip install -r requirements.txt
python main.py
```

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `8765` | WebSocket server port (set by Koyeb) |
| `ACCOUNTS` | from config.json | Comma-separated Twitter handles |
| `BSC_RPC_URL` | `https://bsc-rpc.publicnode.com` | BSC RPC endpoint |
