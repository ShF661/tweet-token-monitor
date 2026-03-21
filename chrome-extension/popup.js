/**
 * Popup logic — reads alerts from storage, manages settings,
 * integrates TokenRefreshController for real-time data.
 */

const $ = (sel) => document.querySelector(sel);

// Elements
const statusBadge = $("#statusBadge");
const statusText = $("#statusText");
const settingsBtn = $("#settingsBtn");
const settingsPanel = $("#settingsPanel");
const serverUrlInput = $("#serverUrlInput");
const saveUrlBtn = $("#saveUrlBtn");
const accountList = $("#accountList");
const newAccountInput = $("#newAccountInput");
const addAccountBtn = $("#addAccountBtn");
const alertsContainer = $("#alertsContainer");
const emptyState = $("#emptyState");
const summaryText = $("#summaryText");
const clearAlertsBtn = $("#clearAlertsBtn");
const alertsFooter = $("#alertsFooter");
const notifyToggle = $("#notifyToggle");
const searchToggleBtn = $("#searchToggleBtn");
const searchBar = $("#searchBar");
const searchInput = $("#searchInput");
const searchClearBtn = $("#searchClearBtn");
const newAlertBar = $("#newAlertBar");
const toastContainer = $("#toastContainer");
const themeToggleBtn = $("#themeToggleBtn");
const themeIconMoon = $("#themeIconMoon");
const themeIconSun = $("#themeIconSun");
const themeIconAmber = $("#themeIconAmber");

// --- Theme toggle (dark → amber → light → dark) ---
const THEME_CYCLE = ["dark", "amber", "light"];

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  themeIconMoon.style.display = theme === "dark" ? "" : "none";
  themeIconAmber.style.display = theme === "amber" ? "" : "none";
  themeIconSun.style.display = theme === "light" ? "" : "none";
}

chrome.storage.local.get({ theme: "dark" }, (r) => {
  applyTheme(r.theme);
});

themeToggleBtn.addEventListener("click", () => {
  const current = document.documentElement.dataset.theme || "dark";
  const idx = THEME_CYCLE.indexOf(current);
  const next = THEME_CYCLE[(idx + 1) % THEME_CYCLE.length];
  applyTheme(next);
  chrome.storage.local.set({ theme: next });
});

// --- Refresh controller ---
const refreshController = new window.TokenRefreshController();

// Persist refresh state every 30s
const STORAGE_PERSIST_INTERVAL = 30000;
let persistTimer = null;

function startPersistLoop() {
  stopPersistLoop();
  persistTimer = setInterval(() => {
    persistStateNow();
  }, STORAGE_PERSIST_INTERVAL);
}

function stopPersistLoop() {
  if (persistTimer !== null) {
    clearInterval(persistTimer);
    persistTimer = null;
  }
}

function startController() {
  refreshController.start({
    onUpdate: (address, newData) => {
      updateTokenCardInPlace(address, newData);
      sortTokenCardsByMcap(address);
    },
    onStateChange: (address, newState) => {
      updateTokenCardState(address, newState);
    },
    onAutoClear: (removedAddresses) => {
      handleAutoClear(removedAddresses);
    },
  });
  startPersistLoop();
}

startController();

// --- Settings toggle ---
const settingsOverlay = $("#settingsOverlay");

function toggleSettings() {
  const isHidden = settingsPanel.classList.contains("hidden");
  settingsPanel.classList.toggle("hidden", !isHidden);
  settingsOverlay.classList.toggle("hidden", !isHidden);
}

settingsBtn.addEventListener("click", toggleSettings);
settingsOverlay.addEventListener("click", toggleSettings);

// --- Notification toggle ---
chrome.storage.local.get({ notificationsEnabled: true }, (r) => {
  notifyToggle.checked = r.notificationsEnabled;
});

notifyToggle.addEventListener("change", () => {
  chrome.storage.local.set({ notificationsEnabled: notifyToggle.checked });
});

// --- Server URL ---
chrome.storage.local.get({ serverUrl: "wss://jinshi886-tweet-token-monitor.hf.space" }, (r) => {
  serverUrlInput.value = r.serverUrl;
});

saveUrlBtn.addEventListener("click", () => {
  const url = serverUrlInput.value.trim();
  if (!url) return;
  // Validate ws:// or wss:// protocol
  if (!url.startsWith("ws://") && !url.startsWith("wss://")) {
    showToast("地址必须以 ws:// 或 wss:// 开头");
    return;
  }
  chrome.storage.local.set({ serverUrl: url });
  saveUrlBtn.textContent = "已保存 ✓";
  saveUrlBtn.classList.add("btn-saved");
  setTimeout(() => {
    saveUrlBtn.textContent = "保存";
    saveUrlBtn.classList.remove("btn-saved");
  }, 1500);
});

// --- Connection status ---
function updateStatus(data) {
  if (data && data.connected) {
    statusBadge.className = "status-badge online";
    statusText.textContent = "已连接";
  } else if (data && data.connecting) {
    statusBadge.className = "status-badge connecting";
    statusText.textContent = "连接中";
  } else {
    statusBadge.className = "status-badge offline";
    statusText.textContent = "未连接";
  }

  if (data && data.monitoringAccounts) {
    renderAccounts(data.monitoringAccounts);
    updateSummary(data.monitoringAccounts.length);
  }
}

function updateSummary(accountCount) {
  chrome.storage.local.get({ alerts: [] }, (r) => {
    const alertCount = r.alerts ? r.alerts.length : 0;
    summaryText.textContent = `监控 ${accountCount} 个账号 · ${alertCount} 条告警`;
  });
}

chrome.storage.local.get({ connectionStatus: null }, (r) => {
  updateStatus(r.connectionStatus);
});

chrome.storage.onChanged.addListener((changes) => {
  if (changes.connectionStatus) {
    updateStatus(changes.connectionStatus.newValue);
  }
  if (changes.alerts && (Date.now() - _selfWriteTime > 1000)) {
    const oldAlerts = changes.alerts.oldValue || [];
    const newAlerts = changes.alerts.newValue || [];
    const hasNewItems = newAlerts.length > oldAlerts.length;

    // Pause refresh during DOM re-render to avoid race conditions
    refreshController.pause();
    renderAlerts(newAlerts);

    // Show new alert indicator if user is scrolled down
    if (hasNewItems && isScrolledDown()) {
      newAlertBar.classList.remove("hidden");
    }
  }
});

// --- Account management ---
function renderAccounts(accounts) {
  accountList.innerHTML = "";
  accounts.forEach((handle) => {
    const tag = document.createElement("span");
    tag.className = "account-tag";
    tag.innerHTML = `<span class="handle">@${escapeHtml(handle)}</span><span class="remove" data-handle="${escapeHtml(handle)}">&times;</span>`;
    accountList.appendChild(tag);
  });

  accountList.querySelectorAll(".remove").forEach((el) => {
    el.addEventListener("click", () => {
      const handle = el.dataset.handle;
      chrome.runtime.sendMessage({
        type: "ws_command",
        payload: { type: "remove_account", data: { handle } },
      });
    });
  });
}

addAccountBtn.addEventListener("click", addAccount);
newAccountInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") addAccount();
});

function addAccount() {
  const handle = newAccountInput.value.trim().replace(/^@/, "");
  if (!handle) return;

  // Validate Twitter handle format
  if (!/^[A-Za-z0-9_]{1,50}$/.test(handle)) {
    newAccountInput.classList.add("input-error");
    newAccountInput.value = "";
    newAccountInput.placeholder = "用户名格式无效";
    setTimeout(() => {
      newAccountInput.classList.remove("input-error");
      newAccountInput.placeholder = "输入 Twitter 用户名";
    }, 1500);
    return;
  }

  const currentTags = accountList.querySelectorAll(".handle");
  const existing = Array.from(currentTags).some(
    (el) => el.textContent.replace("@", "").toLowerCase() === handle.toLowerCase()
  );
  if (existing) {
    newAccountInput.classList.add("input-error");
    newAccountInput.value = "";
    newAccountInput.placeholder = "该账号已存在";
    setTimeout(() => {
      newAccountInput.classList.remove("input-error");
      newAccountInput.placeholder = "输入 Twitter 用户名";
    }, 1500);
    return;
  }

  chrome.runtime.sendMessage({
    type: "ws_command",
    payload: { type: "add_account", data: { handle } },
  });
  newAccountInput.value = "";
}

// --- Alerts rendering ---
function renderAlerts(alerts) {
  // Keep snapshot for persistStateSync (fire-and-forget on unload)
  _lastKnownAlerts = alerts || [];

  const accountCount = accountList.querySelectorAll(".account-tag").length;
  summaryText.textContent = `监控 ${accountCount} 个账号 · ${alerts ? alerts.length : 0} 条告警`;

  if (!alerts || alerts.length === 0) {
    emptyState.style.display = "block";
    alertsFooter.classList.add("hidden");
    alertsContainer.querySelectorAll(".tweet-group").forEach((el) => el.remove());
    refreshController.stop();
    stopPersistLoop();
    return;
  }

  emptyState.style.display = "none";
  alertsFooter.classList.remove("hidden");

  // Group alerts by tweet URL
  const groups = new Map();
  alerts.forEach((alert) => {
    const key = alert.tweet.url;
    if (!groups.has(key)) {
      groups.set(key, { tweet: alert.tweet, tokens: [] });
    }
    groups.get(key).tokens.push(alert.token);
  });

  // Sort tokens within each group by marketCap desc
  groups.forEach((group) => {
    group.tokens.sort((a, b) => Number(b.marketCap) - Number(a.marketCap));
  });

  // Sort groups by tweet time desc (newest first)
  const sortedGroups = [...groups.values()].sort(
    (a, b) => (b.tweet.time || 0) - (a.tweet.time || 0)
  );

  // Clear existing groups
  alertsContainer.querySelectorAll(".tweet-group").forEach((el) => el.remove());

  // Register tokens with refresh controller
  sortedGroups.forEach((group) => {
    group.tokens.forEach((token) => {
      const deployTime = (group.tweet.time || Date.now()) + (token.deployDelay || 0) * 1000;
      refreshController.trackToken(token.address, deployTime, group.tweet.url, token);
    });

    // Merge latest controller data into token objects for rendering
    // (restores saved data from previous session instead of showing stale alert values)
    group.tokens = group.tokens.map((token) => {
      const entry = refreshController.getEntry(token.address);
      if (entry && entry.data && entry.data.marketCap !== undefined) {
        return { ...token, ...entry.data };
      }
      return token;
    });
  });

  // Ensure controller is running (resume if paused, or start fresh)
  if (!refreshController.isRunning) {
    if (refreshController.hasCallbacks()) {
      refreshController.resume();
    } else {
      startController();
    }
  }

  // Render groups
  sortedGroups.forEach((group) => {
    const groupEl = document.createElement("div");
    groupEl.className = "tweet-group";
    groupEl.dataset.tweetUrl = group.tweet.url;

    const ago = formatPreciseTime(group.tweet.time);
    const contentPreview = group.tweet.content || "";
    const initial = (group.tweet.author || "?")[0].toUpperCase();
    const tweetUrl = isValidUrl(group.tweet.url) ? escapeHtml(group.tweet.url) : "#";
    const authorColor = getAuthorColor(group.tweet.author || "");

    // Per-author left border color
    groupEl.style.borderLeftColor = authorColor.border;

    groupEl.innerHTML = `
      <div class="tweet-header">
        <div class="tweet-author">
          <img class="tweet-author-avatar" src="${getAvatarSrc(group.tweet.author)}" referrerpolicy="no-referrer" data-initial="${initial}" data-bg="${authorColor.avatar.bg}" data-fg="${authorColor.avatar.fg}" alt="">
          <span class="tweet-author-name" style="color:${authorColor.avatar.fg}">@${escapeHtml(group.tweet.author)}</span>
        </div>
        <div class="tweet-header-right">
          <span class="tweet-time">${ago}</span>
          <button class="btn-refresh-group" title="刷新所有关联代币">↻</button>
          <a class="tweet-link" href="${tweetUrl}" target="_blank" rel="noopener noreferrer" title="打开推文">↗</a>
          <span class="tweet-chevron">▾</span>
        </div>
      </div>
      <div class="tweet-content"><span class="tweet-text">${escapeHtml(contentPreview)}</span><button class="btn-translate" data-tweet-url="${tweetUrl}" title="翻译">[译]</button></div>
      <div class="tokens-divider"><span class="tokens-divider-label">关联代币</span></div>
      <div class="tweet-tokens"></div>
    `;

    groupEl.querySelector(".tweet-header").addEventListener("click", (e) => {
      if (e.target.closest(".tweet-link") || e.target.closest(".btn-refresh-group")) return;
      groupEl.classList.toggle("collapsed");
    });

    // Refresh all tokens in this tweet group
    const refreshGroupBtn = groupEl.querySelector(".btn-refresh-group");
    if (refreshGroupBtn) {
      refreshGroupBtn.addEventListener("click", async (e) => {
        e.stopPropagation();
        refreshGroupBtn.classList.add("refreshing");
        const cards = groupEl.querySelectorAll(".token-card");
        const addresses = [...cards].map((c) => c.dataset.address).filter(Boolean);
        await Promise.all(addresses.map((addr) => refreshController.manualRefresh(addr)));
        refreshGroupBtn.classList.remove("refreshing");
      });
    }

    // Avatar fallback: on load error, replace img with letter initial
    const avatarImg = groupEl.querySelector(".tweet-author-avatar");
    if (avatarImg) {
      avatarImg.addEventListener("error", () => {
        const fallback = document.createElement("div");
        fallback.className = "tweet-author-avatar-fallback";
        fallback.style.background = avatarImg.dataset.bg;
        fallback.style.color = avatarImg.dataset.fg;
        fallback.textContent = avatarImg.dataset.initial;
        avatarImg.replaceWith(fallback);
      });
    }

    // Translate button
    const translateBtn = groupEl.querySelector(".btn-translate");
    if (translateBtn) {
      translateBtn.addEventListener("click", () => {
        handleTranslation(translateBtn, group.tweet.url, contentPreview);
      });
    }

    const tokensContainer = groupEl.querySelector(".tweet-tokens");

    // Apply progressive token limit
    const tokenLimit = refreshController.getTokenLimit(group.tweet.time || Date.now());
    const visibleTokens = group.tokens.slice(0, tokenLimit);
    const hiddenCount = group.tokens.length - visibleTokens.length;

    visibleTokens.forEach((token) => {
      tokensContainer.appendChild(createTokenCard(token, group.tweet.url));
    });

    // Show collapsed hint if tokens hidden
    if (hiddenCount > 0) {
      const hint = document.createElement("div");
      hint.className = "tokens-collapsed-hint";
      hint.textContent = `还有 ${hiddenCount} 个代币，点击展开`;
      hint.addEventListener("click", () => {
        hint.remove();
        const remaining = group.tokens.slice(tokenLimit);
        remaining.forEach((token) => {
          tokensContainer.appendChild(createTokenCard(token, group.tweet.url));
        });
      });
      tokensContainer.appendChild(hint);
    }

    alertsContainer.appendChild(groupEl);
  });

  // Re-apply active search filter after re-render
  if (searchInput && searchInput.value.trim()) {
    applySearchFilter(searchInput.value.trim());
  }
}

function createTokenCard(token, tweetUrl) {
  const card = document.createElement("div");
  card.className = "token-card";
  card.dataset.address = token.address.toLowerCase();
  card.dataset.tokenName = (token.name || "").toLowerCase();

  // Get state from refresh controller
  const entry = refreshController.getEntry(token.address);
  const state = entry ? entry.state : "active";
  card.dataset.state = state;

  const mcap = formatUsd(token.marketCap);
  const price = formatPrice(token.price);
  const liquidity = formatStatValue(token.liquidity);
  const volume = formatStatValue(token.tradingUsd);
  const holders = formatHolders(token.holderCount);
  const delay = formatDelay(token.deployDelay);
  const shortAddr = token.address.slice(0, 6) + "..." + token.address.slice(-4);
  const bscScanUrl = `https://bscscan.com/token/${encodeURIComponent(token.address)}`;
  const safeTradeUrl = `https://gmgn.ai/bsc/token/${encodeURIComponent(token.address)}`;
  const matchLabel = translateMatchField(token.matchField);

  // New fields
  const deployTimeMs = entry ? entry.deployTime : 0;
  const tokenAge = formatTokenAge(deployTimeMs);
  const pc5m = formatPriceChange(token.priceChange5m);
  const pc1h = formatPriceChange(token.priceChange1h);
  const pc24h = formatPriceChange(token.priceChange24h);
  const txns = formatTxns(token.txnsBuys, token.txnsSells);

  card.innerHTML = `
    <div class="token-top">
      <div class="token-identity">
        <span class="token-state-dot"></span>
        <span class="token-name">$${escapeHtml(token.symbol)}</span>
        <span class="match-badge" title="匹配方式: ${escapeHtml(token.matchField)}">${matchLabel}</span>
        <span class="token-meta" title="代币年龄 · 发推到部署间隔">${tokenAge} · ${delay}</span>
      </div>
      <div class="token-top-right">
        <span class="token-mcap" data-field="mcap">$${mcap}</span>
        <button class="btn-refresh" data-address="${escapeHtml(token.address)}" title="手动刷新">↻</button>
        <span class="btn-dismiss" data-address="${escapeHtml(token.address)}" data-tweet="${escapeHtml(tweetUrl)}">&times;</span>
      </div>
    </div>
    <div class="token-price-row">
      <span class="token-price" data-field="price">$${price}</span>
      <div class="price-changes">
        <span class="price-change ${pc5m.className}" data-field="pc5m" title="5分钟涨跌">5m ${pc5m.text}</span>
        <span class="price-change ${pc1h.className}" data-field="pc1h" title="1小时涨跌">1h ${pc1h.text}</span>
        <span class="price-change ${pc24h.className}" data-field="pc24h" title="24小时涨跌">24h ${pc24h.text}</span>
      </div>
    </div>
    <div class="token-stats-inline">
      <span class="stat-item"><span class="stat-label">持有</span><span data-field="holders">${holders}</span></span>
      <span class="stat-item"><span class="stat-label">池</span><span data-field="liquidity">${liquidity}</span></span>
      <span class="stat-item"><span class="stat-label">量</span><span data-field="volume">${volume}</span></span>
      <span class="stat-item"><span class="stat-label">笔</span><span data-field="txns">${txns}</span></span>
    </div>
    <div class="token-footer">
      <a class="token-address" href="${bscScanUrl}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(token.address)}">${shortAddr}</a>
      <div class="token-social-links" data-field="socialLinks">${buildSocialLinksHtml(token.socialLinks)}</div>
      <div class="token-actions">
        <a class="btn-trade" href="${safeTradeUrl}" target="_blank" rel="noopener noreferrer">交易</a>
        <button class="btn-copy" data-address="${escapeHtml(token.address)}">复制</button>
      </div>
    </div>
  `;

  // Copy button
  card.querySelector(".btn-copy").addEventListener("click", (e) => {
    const btn = e.target;
    navigator.clipboard.writeText(btn.dataset.address)
      .then(() => {
        btn.textContent = "已复制";
        btn.classList.add("copied");
        setTimeout(() => {
          btn.textContent = "复制";
          btn.classList.remove("copied");
        }, 1500);
      })
      .catch(() => showToast("复制失败"));
  });

  // Dismiss button
  card.querySelector(".btn-dismiss").addEventListener("click", (e) => {
    const addr = e.target.dataset.address;
    const tweet = e.target.dataset.tweet;
    dismissAlert(addr, tweet);
  });

  // Manual refresh button
  card.querySelector(".btn-refresh").addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    const addr = btn.dataset.address;
    btn.classList.add("refreshing");

    await refreshController.manualRefresh(addr);

    btn.classList.remove("refreshing");
  });

  return card;
}

// --- In-place DOM update (Path B: no full re-render) ---
function updateTokenCardInPlace(address, newData) {
  const key = address.toLowerCase();
  const card = alertsContainer.querySelector(`.token-card[data-address="${key}"]`);
  if (!card) return;

  // Update mcap with flash
  const mcapEl = card.querySelector('[data-field="mcap"]');
  if (mcapEl) {
    const oldText = mcapEl.textContent;
    const newText = "$" + formatUsd(newData.marketCap);
    if (oldText !== newText) {
      const oldVal = parseDisplayValue(oldText);
      const newVal = Number(newData.marketCap) || 0;
      mcapEl.textContent = newText;
      flashElement(mcapEl, newVal > oldVal);
    }
  }

  // Update price with flash
  const priceEl = card.querySelector('[data-field="price"]');
  if (priceEl) {
    const oldText = priceEl.textContent;
    const newText = "$" + formatPrice(newData.price);
    if (oldText !== newText) {
      const oldVal = parseDisplayValue(oldText);
      const newVal = Number(newData.price) || 0;
      priceEl.textContent = newText;
      flashElement(priceEl, newVal > oldVal);
    }
  }

  // Update holders
  const holdersEl = card.querySelector('[data-field="holders"]');
  if (holdersEl && newData.holderCount !== undefined) {
    holdersEl.textContent = formatHolders(newData.holderCount);
  }

  // Update liquidity
  const liqEl = card.querySelector('[data-field="liquidity"]');
  if (liqEl) {
    liqEl.textContent = formatStatValue(newData.liquidity);
  }

  // Update volume
  const volEl = card.querySelector('[data-field="volume"]');
  if (volEl) {
    volEl.textContent = formatStatValue(newData.tradingUsd);
  }

  // Update price changes
  const pc5mEl = card.querySelector('[data-field="pc5m"]');
  if (pc5mEl && newData.priceChange5m !== undefined) {
    const pc = formatPriceChange(newData.priceChange5m);
    pc5mEl.textContent = "5m " + pc.text;
    pc5mEl.className = `price-change ${pc.className}`;
  }

  const pc1hEl = card.querySelector('[data-field="pc1h"]');
  if (pc1hEl && newData.priceChange1h !== undefined) {
    const pc = formatPriceChange(newData.priceChange1h);
    pc1hEl.textContent = "1h " + pc.text;
    pc1hEl.className = `price-change ${pc.className}`;
  }

  const pc24hEl = card.querySelector('[data-field="pc24h"]');
  if (pc24hEl && newData.priceChange24h !== undefined) {
    const pc = formatPriceChange(newData.priceChange24h);
    pc24hEl.textContent = "24h " + pc.text;
    pc24hEl.className = `price-change ${pc.className}`;
  }

  // Update transaction counts
  const txnsEl = card.querySelector('[data-field="txns"]');
  if (txnsEl && (newData.txnsBuys !== undefined || newData.txnsSells !== undefined)) {
    txnsEl.textContent = formatTxns(newData.txnsBuys, newData.txnsSells);
  }

  // Update social links
  const socialEl = card.querySelector('[data-field="socialLinks"]');
  if (socialEl && newData.socialLinks) {
    const html = buildSocialLinksHtml(newData.socialLinks);
    if (html && socialEl.innerHTML !== html) {
      socialEl.innerHTML = html;
    }
  }
}

function updateTokenCardState(address, newState) {
  const key = address.toLowerCase();
  const card = alertsContainer.querySelector(`.token-card[data-address="${key}"]`);
  if (!card) return;

  card.dataset.state = newState;
}

/**
 * Re-sort token cards within a tweet group by market cap (desc).
 * Called after each token data update.
 */
function sortTokenCardsByMcap(address) {
  const key = address.toLowerCase();
  const card = alertsContainer.querySelector(`.token-card[data-address="${key}"]`);
  if (!card) return;

  const container = card.closest(".tweet-tokens");
  if (!container) return;

  const cards = [...container.querySelectorAll(".token-card")];
  if (cards.length < 2) return;

  // Extract mcap from displayed text for each card
  const sorted = cards.sort((a, b) => {
    const mcapA = parseDisplayValue(a.querySelector('[data-field="mcap"]')?.textContent || "0");
    const mcapB = parseDisplayValue(b.querySelector('[data-field="mcap"]')?.textContent || "0");
    return mcapB - mcapA;
  });

  // Check if order actually changed
  const currentOrder = cards.map((c) => c.dataset.address).join(",");
  const newOrder = sorted.map((c) => c.dataset.address).join(",");
  if (currentOrder === newOrder) return;

  // Re-append in new order (moves DOM nodes without recreating)
  sorted.forEach((c) => container.appendChild(c));
}

function flashElement(el, isUp) {
  el.classList.remove("price-up", "price-down");
  // Force reflow to restart animation
  void el.offsetWidth;
  el.classList.add(isUp ? "price-up" : "price-down");
}

function parseDisplayValue(text) {
  const clean = text.replace(/[$,]/g, "");
  if (clean.endsWith("M")) return parseFloat(clean) * 1e6;
  if (clean.endsWith("K")) return parseFloat(clean) * 1e3;
  return parseFloat(clean) || 0;
}

// --- Storage write serialization to prevent read-modify-write races ---
let _storageLock = Promise.resolve();

function withStorageLock(fn) {
  _storageLock = _storageLock.then(() => fn(), () => fn());
  return _storageLock;
}

// --- Dismiss single alert ---
async function dismissAlert(address, tweetUrl) {
  return withStorageLock(async () => {
    const normalizedAddr = address.toLowerCase();

    const result = await chrome.storage.local.get({ alerts: [] });
    const filtered = result.alerts.filter(
      (a) => !(a.token.address.toLowerCase() === normalizedAddr && a.tweet.url === tweetUrl)
    );

    try {
      _selfWriteTime = Date.now();
      await chrome.storage.local.set({ alerts: filtered });
    } catch (err) {
      console.error("[Popup] Failed to persist dismiss:", err);
      return;
    }

    refreshController.untrackToken(normalizedAddr);
    refreshController.pause();
    renderAlerts(filtered);
  });
}

// --- Clear all alerts ---
clearAlertsBtn.addEventListener("click", () => {
  if (!confirm("确定要清空所有告警吗？")) return;
  refreshController.stop();
  stopPersistLoop();
  refreshController.clearAll();
  _selfWriteTime = Date.now();
  chrome.storage.local.set({ alerts: [], unreadCount: 0, refreshState: {} });
  chrome.action.setBadgeText({ text: "" });
  renderAlerts([]);
});

// --- Helpers ---

// Local avatar mapping: Twitter handle → local file in avatars/
const LOCAL_AVATARS = {
  cz_binance: "avatars/cz_binance.jpg",
  heyibinance: "avatars/heyibinance.jpg",
  elonmusk: "avatars/elonmusk.jpg",
};

function getAvatarSrc(handle) {
  const key = (handle || "").toLowerCase();
  if (LOCAL_AVATARS[key]) return LOCAL_AVATARS[key];
  return `https://unavatar.io/twitter/${encodeURIComponent(handle)}`;
}

// Deterministic color per author handle for visual anchoring
const AVATAR_COLORS = [
  { bg: "rgba(0, 212, 170, 0.15)", fg: "#00D4AA" },
  { bg: "rgba(59, 130, 246, 0.15)", fg: "#3B82F6" },
  { bg: "rgba(255, 184, 0, 0.15)",  fg: "#FFB800" },
  { bg: "rgba(168, 85, 247, 0.15)", fg: "#A855F7" },
  { bg: "rgba(236, 72, 153, 0.15)", fg: "#EC4899" },
  { bg: "rgba(245, 158, 11, 0.15)", fg: "#F59E0B" },
  { bg: "rgba(20, 184, 166, 0.15)", fg: "#14B8A6" },
  { bg: "rgba(239, 68, 68, 0.15)",  fg: "#EF4444" },
];

const LEFT_BORDER_COLORS = [
  "#00D4AA", "#3B82F6", "#FFB800", "#A855F7",
  "#EC4899", "#F59E0B", "#14B8A6", "#EF4444",
];

function getAuthorColor(handle) {
  let hash = 0;
  for (let i = 0; i < handle.length; i++) {
    hash = ((hash << 5) - hash + handle.charCodeAt(i)) | 0;
  }
  const idx = Math.abs(hash) % AVATAR_COLORS.length;
  return { avatar: AVATAR_COLORS[idx], border: LEFT_BORDER_COLORS[idx] };
}

const MATCH_FIELD_LABELS = {
  twitterUrl: "推特链接",
  twitter: "推特",
  name: "代币名",
  symbol: "代币符号",
  description: "描述",
  website: "官网",
  telegram: "电报",
};

function translateMatchField(field) {
  if (!field) return "";
  return MATCH_FIELD_LABELS[field] || field;
}

function formatUsd(val) {
  const n = Number(val);
  if (isNaN(n) || n === 0) return "0";
  if (n >= 1e6) return (n / 1e6).toFixed(1) + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(1) + "K";
  return n.toFixed(0);
}

function formatHolders(val) {
  const n = Number(val);
  return n > 0 ? n.toLocaleString() : "—";
}

function formatStatValue(val) {
  const n = Number(val);
  return n > 0 ? "$" + formatUsd(n) : "—";
}

function formatPrice(val) {
  const n = Number(val);
  if (n === 0 || isNaN(n)) return "0";
  if (n >= 1) return n.toLocaleString(undefined, { maximumFractionDigits: 2 });
  if (n >= 0.01) return n.toFixed(4);

  // DEX subscript zero notation: 0.000004 → 0.0₅4
  const str = n.toFixed(20);
  const decimalPart = str.split(".")[1];
  let zeroCount = 0;
  for (let i = 0; i < decimalPart.length; i++) {
    if (decimalPart[i] === "0") zeroCount++;
    else break;
  }
  const SUBSCRIPTS = "₀₁₂₃₄₅₆₇₈₉";
  const subscript = String(zeroCount).split("").map(d => SUBSCRIPTS[parseInt(d)]).join("");
  const significant = decimalPart.slice(zeroCount).replace(/0+$/, "").slice(0, 4);
  return `0.0${subscript}${significant}`;
}

function formatDelay(seconds) {
  if (!seconds) return "?s";
  if (seconds < 60) return seconds + "s";
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return s > 0 ? `${m}m${s}s` : `${m}m`;
}

function formatPriceChange(val) {
  if (val === null || val === undefined) return { text: "—", className: "change-neutral" };
  const n = Number(val);
  if (isNaN(n)) return { text: "—", className: "change-neutral" };
  const sign = n > 0 ? "+" : "";
  const text = `${sign}${n.toFixed(1)}%`;
  const className = n > 0 ? "change-up" : n < 0 ? "change-down" : "change-neutral";
  return { text, className };
}

function formatTokenAge(deployTime) {
  if (!deployTime) return "—";
  const ageSec = (Date.now() - deployTime) / 1000;
  if (ageSec < 0) return "0m";
  if (ageSec < 3600) return Math.floor(ageSec / 60) + "m";
  if (ageSec < 86400) return Math.floor(ageSec / 3600) + "h";
  return Math.floor(ageSec / 86400) + "d";
}

function formatTxns(buys, sells) {
  const b = Number(buys);
  const s = Number(sells);
  if (isNaN(b) && isNaN(s)) return "—";
  return `${isNaN(b) ? 0 : b}/${isNaN(s) ? 0 : s}`;
}

function formatPreciseTime(ts) {
  if (!ts) return "";
  const d = new Date(ts);
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const hms = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;

  const diffSec = Math.floor((now - d) / 1000);
  let ago;
  if (diffSec < 60) ago = `${diffSec}秒前`;
  else if (diffSec < 3600) ago = `${Math.floor(diffSec / 60)}分前`;
  else if (diffSec < 86400) ago = `${Math.floor(diffSec / 3600)}小时前`;
  else ago = `${Math.floor(diffSec / 86400)}天前`;

  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();

  if (sameDay) return `${hms} (${ago})`;
  const datePrefix = `${pad(d.getMonth() + 1)}/${pad(d.getDate())}`;
  return `${datePrefix} ${hms} (${ago})`;
}

function escapeHtml(str) {
  if (str == null) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function buildSocialLinksHtml(links) {
  if (!links || typeof links !== "object") return "";
  const parts = [];
  if (links.website) {
    parts.push(`<a class="social-link" href="${escapeHtml(links.website)}" target="_blank" rel="noopener noreferrer" title="官网">🌐</a>`);
  }
  if (links.twitter) {
    const url = links.twitter.startsWith("http") ? links.twitter : `https://x.com/${links.twitter}`;
    parts.push(`<a class="social-link" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer" title="Twitter">𝕏</a>`);
  }
  if (links.telegram) {
    const url = links.telegram.startsWith("http") ? links.telegram : `https://t.me/${links.telegram}`;
    parts.push(`<a class="social-link" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer" title="Telegram">✈</a>`);
  }
  return parts.join("");
}

function isValidUrl(str) {
  if (!str || typeof str !== "string") return false;
  try {
    const url = new URL(str);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

// ═══ SEARCH (FEAT-2) ═══

let searchDebounceTimer = null;

searchToggleBtn.addEventListener("click", () => {
  searchBar.classList.toggle("hidden");
  if (!searchBar.classList.contains("hidden")) {
    searchInput.focus();
  } else {
    searchInput.value = "";
    searchClearBtn.classList.add("hidden");
    clearSearchFilter();
  }
});

searchInput.addEventListener("input", () => {
  const val = searchInput.value;
  searchClearBtn.classList.toggle("hidden", val.length === 0);

  clearTimeout(searchDebounceTimer);
  searchDebounceTimer = setTimeout(() => {
    applySearchFilter(val.trim());
  }, 300);
});

searchClearBtn.addEventListener("click", () => {
  searchInput.value = "";
  searchClearBtn.classList.add("hidden");
  clearSearchFilter();
  searchInput.focus();
});

function applySearchFilter(query) {
  if (!query) {
    clearSearchFilter();
    return;
  }

  const q = query.toLowerCase();
  const isContract = q.startsWith("0x") && query.length > 10;
  const isEntity = query.startsWith("@");
  const entityQ = isEntity ? q.slice(1) : null;

  const groups = alertsContainer.querySelectorAll(".tweet-group");
  groups.forEach((group) => {
    const author = (group.querySelector(".tweet-author-name")?.textContent || "").toLowerCase();
    const cards = group.querySelectorAll(".token-card");

    let groupMatch = false;

    if (isContract) {
      cards.forEach((card) => {
        const addr = card.dataset.address || "";
        const match = addr.includes(q);
        card.style.display = match ? "" : "none";
        if (match) groupMatch = true;
      });
    } else if (isEntity) {
      if (author.includes(entityQ)) {
        groupMatch = true;
        cards.forEach((card) => { card.style.display = ""; });
      } else {
        cards.forEach((card) => { card.style.display = "none"; });
      }
    } else {
      if (author.includes(q)) {
        groupMatch = true;
        cards.forEach((card) => { card.style.display = ""; });
      } else {
        cards.forEach((card) => {
          const symbol = (card.querySelector(".token-name")?.textContent || "").toLowerCase();
          const tokenName = card.dataset.tokenName || "";
          const match = symbol.includes(q) || tokenName.includes(q);
          card.style.display = match ? "" : "none";
          if (match) groupMatch = true;
        });
      }
    }

    group.style.display = groupMatch ? "" : "none";
  });
}

function clearSearchFilter() {
  const groups = alertsContainer.querySelectorAll(".tweet-group");
  groups.forEach((group) => {
    group.style.display = "";
    group.querySelectorAll(".token-card").forEach((card) => {
      card.style.display = "";
    });
  });
}

// ═══ TOAST (FEAT-3) ═══

function showToast(message, duration = 2000) {
  const toast = document.createElement("div");
  toast.className = "toast";
  toast.textContent = message;
  toastContainer.appendChild(toast);
  setTimeout(() => toast.remove(), duration);
}

// ═══ AUTO-CLEAR HANDLER (FEAT-3) ═══

async function handleAutoClear(removedAddresses) {
  return withStorageLock(async () => {
    const removedSet = new Set(removedAddresses.map((a) => a.toLowerCase()));

    const result = await chrome.storage.local.get({ alerts: [] });
    const filtered = result.alerts.filter(
      (a) => !removedSet.has(a.token.address.toLowerCase())
    );

    const removedCount = result.alerts.length - filtered.length;
    if (removedCount === 0) return;

    await chrome.storage.local.set({ alerts: filtered });
    renderAlerts(filtered);
    showToast(`已清理 ${removedCount} 个无效代币`);
  });
}

// ═══ SCROLL BEHAVIORS (FEAT-4) ═══

function isScrolledDown() {
  return (window.scrollY || window.pageYOffset) > 100;
}

$(".header").addEventListener("dblclick", (e) => {
  if (e.target.closest("button, a")) return;
  window.scrollTo({ top: 0, behavior: "smooth" });
});

newAlertBar.addEventListener("click", () => {
  window.scrollTo({ top: 0, behavior: "smooth" });
  newAlertBar.classList.add("hidden");
});

window.addEventListener("scroll", () => {
  if (!isScrolledDown()) {
    newAlertBar.classList.add("hidden");
  }
});

// ═══ TRANSLATION (FEAT-5) ═══

const translationCache = new Map();

async function handleTranslation(btn, tweetUrl, originalText) {
  const contentEl = btn.closest(".tweet-content");
  const existingTranslation = contentEl.querySelector(".tweet-translation");

  // Toggle: if translation already visible, collapse it
  if (existingTranslation) {
    existingTranslation.remove();
    btn.classList.remove("active");
    return;
  }

  // Check cache
  if (translationCache.has(tweetUrl)) {
    insertTranslation(contentEl, btn, translationCache.get(tweetUrl));
    return;
  }

  // Detect target language: if content looks Chinese → translate to English, else → Chinese
  const hasChinese = /[\u4e00-\u9fff]/.test(originalText);
  const targetLang = hasChinese ? "en" : "zh-CN";

  btn.textContent = "...";
  btn.disabled = true;

  try {
    const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(targetLang)}&dt=t&q=${encodeURIComponent(originalText)}`;
    const resp = await fetch(url);

    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);

    const json = await resp.json();
    const translated = (json[0] || [])
      .map((seg) => (seg && seg[0]) || "")
      .join("");

    translationCache.set(tweetUrl, translated);
    insertTranslation(contentEl, btn, translated);
  } catch (err) {
    console.error("[Translate] Failed:", err);
    btn.textContent = "[译]";
    btn.disabled = false;
    showToast("翻译失败，请稍后重试");
  }
}

function insertTranslation(contentEl, btn, text) {
  const div = document.createElement("div");
  div.className = "tweet-translation";
  div.textContent = text;
  contentEl.appendChild(div);
  btn.textContent = "[译]";
  btn.disabled = false;
  btn.classList.add("active");
}

// --- Init: load alerts, restore refresh state, clear badge ---
chrome.storage.local.get({ alerts: [], refreshState: null }, (r) => {
  if (r.refreshState) {
    refreshController.importState(r.refreshState);
  }
  renderAlerts(r.alerts);

  // Prune orphaned tokens from importState that are not in current alerts
  const activeAddresses = new Set(
    (r.alerts || []).map((a) => a.token.address.toLowerCase())
  );
  for (const key of refreshController.getTrackedAddresses()) {
    if (!activeAddresses.has(key)) {
      refreshController.untrackToken(key);
    }
  }

  // Trigger immediate refresh of all tokens, newest first
  if (refreshController.tokens.size > 0) {
    refreshController.refreshAllNow();
    startPersistLoop();
  }
});

// Save state immediately when panel is closing or hidden
let _selfWriteTime = 0;

function persistStateNow() {
  if (refreshController.tokens.size === 0) return;

  const refreshState = refreshController.exportState();

  withStorageLock(async () => {
    const r = await chrome.storage.local.get({ alerts: [] });
    const updatedAlerts = (r.alerts || []).map((alert) => {
      const entry = refreshController.getEntry(alert.token.address);
      if (entry && entry.lastRefresh > 0 && entry.data) {
        return { ...alert, token: { ...alert.token, ...entry.data } };
      }
      return alert;
    });
    _selfWriteTime = Date.now();
    _lastKnownAlerts = updatedAlerts;
    await chrome.storage.local.set({ refreshState, alerts: updatedAlerts });
  });
}

/**
 * Synchronous persist for panel close — saves both refreshState AND updates
 * alerts with latest token data. Uses fire-and-forget chrome.storage.local.set
 * because async operations are killed when the side panel unloads.
 *
 * To ensure data is saved reliably, we also persist periodically via the
 * persistTimer and on every visibilitychange to "hidden".
 */
function persistStateSync() {
  if (refreshController.tokens.size === 0) return;

  const refreshState = refreshController.exportState();

  // Build updated alerts synchronously from the last known alerts snapshot
  // We keep a module-level snapshot updated on every render + persist cycle
  const updatedAlerts = (_lastKnownAlerts || []).map((alert) => {
    const entry = refreshController.getEntry(alert.token.address);
    if (entry && entry.lastRefresh > 0 && entry.data) {
      return { ...alert, token: { ...alert.token, ...entry.data } };
    }
    return alert;
  });

  // Fire-and-forget: best-effort save before unload
  chrome.storage.local.set({ refreshState, alerts: updatedAlerts });
}

// Module-level snapshot of alerts, updated by renderAlerts() and persistStateNow()
let _lastKnownAlerts = null;

window.addEventListener("beforeunload", persistStateSync);
window.addEventListener("pagehide", persistStateSync);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") {
    persistStateSync();
  } else if (document.visibilityState === "visible") {
    // Panel reopened (e.g. after being hidden but not fully closed)
    // Trigger a full refresh of all tokens
    if (refreshController.tokens.size > 0) {
      refreshController.refreshAllNow();
    }
  }
});

// Clear unread badge when popup opens
chrome.storage.local.set({ unreadCount: 0 });
chrome.action.setBadgeText({ text: "" });
