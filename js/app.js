/**
 * app.js (完全ブラウザ完結・PWA対応版)
 * - 作戦ボードモード ＆ 動画AI解析モードの切り替えとデータ連携
 * - Service Worker登録 ＆ スマホのホーム画面追加（PWAインストール）・URL共有サポート
 */

import { TacticalBoardController } from "./board.js?v=2.4";
import { VideoTrackerController } from "./tracker.js?v=2.4";

function showToast(message, isError = false) {
  const container = document.getElementById("toast-container");
  if (!container) return;

  const toast = document.createElement("div");
  toast.className = `toast${isError ? " error" : ""}`;
  toast.textContent = message;
  container.appendChild(toast);

  setTimeout(() => {
    toast.style.opacity = "0";
    toast.style.transition = "opacity 0.25s ease";
    setTimeout(() => toast.remove(), 260);
  }, 3400);
}

// PWA Service Worker の登録と旧バグキャッシュの即時強制更新
if ("serviceWorker" in navigator) {
  window.addEventListener("load", async () => {
    try {
      const reg = await navigator.serviceWorker.register("./sw.js?v=2.4", { updateViaCache: "none" });
      await reg.update();
    } catch (_) {
      // file:// 等で開かれた場合はスキップ
    }
  });

  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (!sessionStorage.getItem("soccer_sw_v5_updated")) {
      sessionStorage.setItem("soccer_sw_v5_updated", "1");
      window.location.reload();
    }
  });
}

let deferredInstallPrompt = null;
window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  deferredInstallPrompt = e;
});

document.addEventListener("DOMContentLoaded", () => {
  const tabBoard = document.getElementById("tab-board");
  const tabTracker = document.getElementById("tab-tracker");
  const viewBoard = document.getElementById("view-board");
  const viewTracker = document.getElementById("view-tracker");

  const boardController = new TacticalBoardController(showToast);

  const switchMode = (mode) => {
    const isBoard = mode === "board";
    tabBoard.classList.toggle("active", isBoard);
    tabBoard.setAttribute("aria-selected", String(isBoard));
    tabTracker.classList.toggle("active", !isBoard);
    tabTracker.setAttribute("aria-selected", String(!isBoard));

    viewBoard.classList.toggle("active", isBoard);
    viewTracker.classList.toggle("active", !isBoard);

    if (isBoard) {
      trackerController.stopSyncPlayback();
      requestAnimationFrame(() => boardController.render());
    } else {
      boardController.stopPlayback();
      requestAnimationFrame(() => trackerController.onTabActivated());
    }
  };

  const trackerController = new VideoTrackerController(showToast, (exportedData) => {
    boardController.importFromTrackerData(exportedData);
    switchMode("board");
    const count = exportedData.scenes.length;
    if (count > 1) {
      showToast(`動画の動き（全${count}シーン）を作戦ボードに取り込みました！「▶ 再生」や手動修正で反省に使えます`);
    } else {
      showToast("動画の配置を作戦ボードに取り込みました！選手を動かして反省に使えます");
    }
  });

  tabBoard.addEventListener("click", () => switchMode("board"));
  tabTracker.addEventListener("click", () => switchMode("tracker"));

  // スマホアプリ化（PWAホーム画面追加）＆共有モーダル
  const modalPwa = document.getElementById("modal-pwa");
  const btnOpenPwa = document.getElementById("btn-open-pwa");
  const btnClosePwa = document.getElementById("btn-close-pwa");
  const btnInstallNative = document.getElementById("btn-install-native");
  const btnShareUrl = document.getElementById("btn-share-url");

  btnOpenPwa.addEventListener("click", async () => {
    if (deferredInstallPrompt) {
      deferredInstallPrompt.prompt();
      const choice = await deferredInstallPrompt.userChoice;
      if (choice && choice.outcome === "accepted") {
        showToast("ホーム画面にアプリを追加しました！");
      }
      deferredInstallPrompt = null;
      return;
    }
    modalPwa.classList.remove("hidden");
    if (btnInstallNative) {
      btnInstallNative.classList.toggle("hidden", !deferredInstallPrompt);
    }
  });

  btnClosePwa.addEventListener("click", () => modalPwa.classList.add("hidden"));
  modalPwa.addEventListener("click", (e) => {
    if (e.target === modalPwa) modalPwa.classList.add("hidden");
  });

  if (btnShareUrl) {
    btnShareUrl.addEventListener("click", async () => {
      const shareUrl = window.location.href;
      if (navigator.share) {
        try {
          await navigator.share({
            title: "Soccer Tactical AI - 作戦ボード＆動画解析",
            text: "スマホで使えるサッカー動画トラッキング＆5対5反省作戦ボード",
            url: shareUrl,
          });
          return;
        } catch (_) {}
      }
      try {
        await navigator.clipboard.writeText(shareUrl);
        showToast("URLをコピーしました！スマホやLINEに貼り付けて開けます");
      } catch (_) {
        showToast(`URL: ${shareUrl}`);
      }
    });
  }
});
