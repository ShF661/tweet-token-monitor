/**
 * Background service worker — maintains WebSocket connection + handles alerts.
 * Uses chrome.alarms to keep the service worker alive.
 */

const DEFAULT_WS_URL = "wss://jinshi886-tweet-token-monitor.hf.space";
const KEEPALIVE_ALARM = "keepalive";

let ws = null;
let wsUrl = DEFAULT_WS_URL;

// --- Storage write lock to prevent concurrent read-modify-write races ---
let _bgStorageLock = Promise.resolve();
function withBgLock(fn) {
  _bgStorageLock = _bgStorageLock.then(() => fn(), () => fn());
  return _bgStorageLock;
}

// --- Input validation for WebSocket messages ---
const BSC_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

function isValidAlertData(data) {
  if (!data || typeof data !== "object") return false;
  if (!data.token || typeof data.token !== "object") return false;
  if (!data.tweet || typeof data.tweet !== "object") return false;
  if (typeof data.token.address !== "string" || !BSC_ADDRESS_RE.test(data.token.address)) return false;
  if (typeof data.token.symbol !== "string" || data.token.symbol.length > 30) return false;
  if (typeof data.tweet.author !== "string" || data.tweet.author.length > 100) return false;
  if (typeof data.tweet.url !== "string" || data.tweet.url.length > 500) return false;
  return true;
}

function sanitizeAlertData(data) {
  return {
    ...data,
    token: {
      ...data.token,
      address: data.token.address.toLowerCase(),
      symbol: String(data.token.symbol || "").slice(0, 30),
      name: String(data.token.name || "").slice(0, 100),
      description: String(data.token.description || "").slice(0, 500),
    },
    tweet: {
      ...data.tweet,
      author: String(data.tweet.author || "").slice(0, 100),
      url: String(data.tweet.url || "").slice(0, 500),
      content: String(data.tweet.content || "").slice(0, 1000),
    },
  };
}

// --- Side panel: click icon to open side panel ---
try {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
} catch (e) {
  console.error("[BG] Side panel error:", e);
}

// --- Keep-alive alarm (prevents SW from being killed) ---
chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.4 }); // ~25s

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === KEEPALIVE_ALARM) {
    ensureConnected();
  }
});

// --- Load config and connect ---
chrome.storage.local.get({ serverUrl: DEFAULT_WS_URL }, (result) => {
  wsUrl = result.serverUrl;
  connect();
});

// Listen for config changes
chrome.storage.onChanged.addListener((changes) => {
  if (changes.serverUrl) {
    wsUrl = changes.serverUrl.newValue || DEFAULT_WS_URL;
    // Clear stale alerts & badge from previous server
    chrome.storage.local.set({ alerts: [], unreadCount: 0 });
    chrome.action.setBadgeText({ text: "" });
    reconnect();
  }
});

// --- WebSocket connection ---
function ensureConnected() {
  if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
    connect();
  }
}

function connect() {
  if (ws) {
    ws.onclose = null;
    ws.close();
  }

  console.log("[BG] Connecting to", wsUrl);
  chrome.storage.local.set({ connectionStatus: { connecting: true } });

  try {
    ws = new WebSocket(wsUrl);
  } catch (e) {
    console.error("[BG] WebSocket constructor error:", e);
    chrome.storage.local.set({ connectionStatus: { connected: false } });
    return;
  }

  ws.onopen = () => {
    // connected
  };

  ws.onmessage = (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }

    console.log("[BG] Received:", msg.type);

    if (msg.type === "status") {
      const accounts = Array.isArray(msg.data?.monitoringAccounts)
        ? msg.data.monitoringAccounts
        : [];
      chrome.storage.local.set({
        connectionStatus: {
          connected: true,
          monitoringAccounts: accounts,
        },
      });
    } else if (msg.type === "alert") {
      if (!isValidAlertData(msg.data)) {
        console.warn("[BG] Dropped malformed alert:", msg.data);
        return;
      }
      handleAlert(sanitizeAlertData(msg.data));
    }
  };

  ws.onclose = () => {
    chrome.storage.local.set({ connectionStatus: { connected: false } });
  };

  ws.onerror = (e) => {
    console.error("[BG] WebSocket error:", e);
  };
}

function reconnect() {
  if (ws) {
    ws.onclose = null;
    ws.close();
  }
  connect();
}

// --- Commands from popup (validate sender) ---
chrome.runtime.onMessage.addListener((msg, sender) => {
  // Only accept messages from our own extension pages
  if (sender.id !== chrome.runtime.id) return false;

  if (msg.type === "ws_command" && ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg.payload));
  }
  return false;
});

// --- Alert handling (serialized with lock) ---
async function handleAlert(alertData) {
  return withBgLock(async () => {
    const result = await chrome.storage.local.get({ alerts: [] });
    const alerts = result.alerts;

    // Dedup by token address + tweet url
    const key = `${alertData.token.address}_${alertData.tweet.url}`;
    const exists = alerts.some(
      (a) => `${a.token.address}_${a.tweet.url}` === key
    );
    if (exists) return;

    const newAlerts = [alertData, ...alerts].slice(0, 100);
    await chrome.storage.local.set({ alerts: newAlerts });

    // Update badge
    const unread = (await chrome.storage.local.get({ unreadCount: 0 })).unreadCount;
    const newCount = unread + 1;
    await chrome.storage.local.set({ unreadCount: newCount });
    chrome.action.setBadgeText({ text: String(newCount) });
    chrome.action.setBadgeBackgroundColor({ color: "#ef4444" });

    // System notification (check toggle)
    const prefs = await chrome.storage.local.get({ notificationsEnabled: true });
    console.log("[BG] notificationsEnabled =", prefs.notificationsEnabled);
    if (prefs.notificationsEnabled === true) {
      const safeSymbol = String(alertData.token.symbol || "").replace(/[^\w$]/g, "").slice(0, 20);
      const safeAuthor = String(alertData.tweet.author || "").replace(/[^\w_]/g, "").slice(0, 50);
      const safeMcap = Number(alertData.token.marketCap) || 0;
      const safeMatch = String(alertData.token.matchField || "").slice(0, 30);

      chrome.notifications.create({
        type: "basic",
        iconUrl: "icons/icon128.png",
        title: `$${safeSymbol} 匹配 @${safeAuthor}`,
        message: `市值: $${safeMcap.toLocaleString()} | ${safeMatch}`,
      });
    }
  });
}

// --- Notification click: open side panel (with Brave fallback) ---
chrome.notifications.onClicked.addListener(async (notificationId) => {
  chrome.notifications.clear(notificationId);
  try {
    const win = await chrome.windows.getLastFocused();
    if (win && win.id !== chrome.windows.WINDOW_ID_NONE) {
      // Focus the window first — required for Brave browser
      await chrome.windows.update(win.id, { focused: true });
      await new Promise((resolve) => setTimeout(resolve, 150));
      try {
        await chrome.sidePanel.open({ windowId: win.id });
      } catch (panelErr) {
        console.warn("[BG] sidePanel.open failed, tab fallback:", panelErr);
        await chrome.tabs.create({ url: "popup.html" });
      }
    } else {
      await chrome.tabs.create({ url: "popup.html" });
    }
    await chrome.storage.local.set({ unreadCount: 0 });
    chrome.action.setBadgeText({ text: "" });
  } catch (e) {
    console.error("[BG] Notification click handler failed:", e);
    try {
      await chrome.tabs.create({ url: "popup.html" });
    } catch (_) { /* exhausted fallbacks */ }
  }
});
