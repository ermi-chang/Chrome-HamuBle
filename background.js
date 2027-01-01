// HamuBle - Background Service Worker v12.3.1

const GBF_ORIGIN = 'https://game.granbluefantasy.jp/';

// ── 敵画像 ID 捕捉（enemy_{imgId}.js のファイル名から取得）────
// { [tabId]: { questId: string, ids: number[] } }
const enemyImgBuffer = {};

chrome.webRequest.onCompleted.addListener(
  (details) => {
    const tabId = details.tabId;
    if (tabId < 0) return;
    const m = details.url.match(/\/enemy_(\d+)\.js/);
    if (!m) return;
    // アクティブな自発セッションがない場合は無視（orphan防止）
    if (!enemyImgBuffer[tabId]) return;
    enemyImgBuffer[tabId].ids.push(Number(m[1]));
  },
  { urls: ['*://*.akamaized.net/*/enemy_*.js'] }
);

// ── Service Worker 起動ごとにパネル動作を設定（onInstalledだけでは再起動時に漏れる）──
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false });

// ── 起動時に既存GBFタブのサイドパネルを有効化 ──
chrome.tabs.query({ url: 'https://game.granbluefantasy.jp/*' }).then((tabs) => {
  for (const tab of tabs) {
    chrome.sidePanel.setOptions({ tabId: tab.id, path: 'sidepanel.html', enabled: true });
  }
});

// ── アイコンクリック → パネルを開く ─
chrome.action.onClicked.addListener(async (tab) => {
  if (!tab.url?.startsWith(GBF_ORIGIN)) return;

  // sidePanel.open() はユーザージェスチャーの同期スタック内で呼ぶ必要がある
  // await を挟むとジェスチャーコンテキストが失われるため、open を最初に呼ぶ
  try {
    await chrome.sidePanel.open({ tabId: tab.id });
  } catch (e) {
    console.error('sidePanel.open failed:', e);
  }
});

// ── GBFページでのみサイドパネルを有効化 ──
chrome.tabs.onUpdated.addListener(async (tabId, _info, tab) => {
  if (!tab.url) return;
  await chrome.sidePanel.setOptions({
    tabId,
    path: 'sidepanel.html',
    enabled: tab.url.startsWith(GBF_ORIGIN),
  });
});

// ── 画像を取得して base64 data URL にする ──
// 取得失敗（HTTP エラー・画像以外の応答）は reject する。壊れた内容をキャッシュしないため。
function fetchImageAsDataUrl(url) {
  return fetch(url).then(r => {
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.blob();
  }).then(blob => new Promise((resolve, reject) => {
    if (!String(blob.type).startsWith('image/')) { reject(new Error('not image')); return; }
    const reader = new FileReader();
    reader.onloadend = () => {
      const dataUrl = reader.result;
      if (typeof dataUrl === 'string' && dataUrl.startsWith('data:image/')) resolve(dataUrl);
      else reject(new Error('read failed'));
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  }));
}

function sendToPanel(message) {
  chrome.runtime.sendMessage(message).catch(() => {});
}

// ── メッセージ処理 ───────────────────────────────────
// content.js のメッセージは sidepanel.js にも直接届くため、ここで再中継しない
// （再中継すると同じ通知が 2 回処理される）。background が担うのは敵画像 ID の解決と画像取得のみ。
chrome.runtime.onMessage.addListener((message, sender) => {
  // SELF_HOST_DETECTED の敵画像 ID 解決は background で行う。
  if (message.type === 'SELF_HOST_DETECTED') {
    const tabId = sender.tab?.id;
    if (tabId) {
      enemyImgBuffer[tabId] = { questId: message.questId, ids: [] };

      const resolve = () => {
        const buf = enemyImgBuffer[tabId];
        if (!buf || buf.questId !== message.questId) return;
        if (buf.ids.length === 0) { delete enemyImgBuffer[tabId]; return; }
        const mainId = Math.min(...buf.ids);
        const imgUrl = `https://prd-game-a-granbluefantasy.akamaized.net/assets/img_mid/sp/assets/enemy/s/${mainId}.png`;
        delete enemyImgBuffer[tabId];
        const notify = (thumbnailSrc) => sendToPanel({ type: 'ENEMY_IMG_RESOLVED', questId: message.questId, thumbnailSrc });
        chrome.storage.local.get('gbfRfEnemyImgCache', (data) => {
          const cached = (data.gbfRfEnemyImgCache || {})[message.questId];
          // 取得済み（正常な画像）なら取り直さない
          if (typeof cached === 'string' && cached.startsWith('data:image/')) return;
          fetchImageAsDataUrl(imgUrl).then(dataUrl => {
            // ストレージに永続キャッシュ
            chrome.storage.local.get('gbfRfEnemyImgCache', (latest) => {
              const cache = latest.gbfRfEnemyImgCache || {};
              cache[message.questId] = dataUrl;
              chrome.storage.local.set({ gbfRfEnemyImgCache: cache });
            });
            notify(dataUrl);
          }).catch(() => {
            // 取得に失敗した場合は保存せず、URL直指定でフォールバック（次回の自発で取り直す）
            notify(imgUrl);
          });
        });
      };

      // Phase 1: 3秒後に試行
      setTimeout(() => {
        const buf = enemyImgBuffer[tabId];
        if (buf && buf.questId === message.questId && buf.ids.length > 0) {
          resolve();
        } else {
          // Phase 2: リロード等で遅延した場合に備え追加7秒待機（計10秒）
          setTimeout(resolve, 7000);
        }
      }, 3000);
    }
    return;
  }
  // sidepanel が「未キャッシュ時のみ」依頼するドロップアイコン取得 (s/.jpg)
  if (message.type === 'DROP_ICON_FETCH') {
    const { watchId, iconUrl } = message;
    if (!watchId || !iconUrl) return;
    fetchImageAsDataUrl(iconUrl)
      .catch(() => '')
      .then(iconCached => sendToPanel({ type: 'DROP_ICON_RESOLVED', watchId, iconUrl, iconCached }));
    return;
  }
  // ── mypage グローバルバナー画像の base64 化 ──
  // sidepanel が「未キャッシュ時のみ」依頼する EVENT_BANNER_FETCH を受けて取得する。
  // 失敗時は空 bannerSrc を返して pending 解除（URL 表示にフォールバック・次回再試行可）
  if (message.type === 'EVENT_BANNER_FETCH') {
    const { path, imgUrl } = message;
    if (!path || !imgUrl) return;
    fetchImageAsDataUrl(imgUrl)
      .catch(() => '')
      .then(bannerSrc => sendToPanel({ type: 'EVENT_BANNER_RESOLVED', path, imgUrl, bannerSrc }));
    return;
  }
});
