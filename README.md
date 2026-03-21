---
title: Tweet Token Monitor
emoji: "\U0001F426"
colorFrom: blue
colorTo: purple
sdk: docker
app_port: 7860
---

# Tweet Token Monitor

Real-time celebrity tweet monitoring + BSC token scanner.

Monitors Twitter accounts via HyperX, scans Four.Meme and Flap.sh for matching tokens, pushes alerts to Chrome extension via WebSocket.

## Cloud Deploy (Hugging Face Spaces)

This app runs as a Docker Space on Hugging Face. After deploy, your Chrome extension connects to:

```
wss://<your-username>-tweet-token-monitor.hf.space
```

## Local Development

```bash
pip install -r requirements.txt
python main.py
```

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `7860` | WebSocket server port (set by HF Spaces) |
| `ACCOUNTS` | from config.json | Comma-separated Twitter handles |
| `BSC_RPC_URL` | `https://bsc-rpc.publicnode.com` | BSC RPC endpoint |
