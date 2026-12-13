/**
 * tracker.js (完全スマホブラウザ内完結版)
 * - 動画を外部サーバーへ送信せず URL.createObjectURL で端末内直接読み込み（通信量ゼロ・待ち時間ゼロ）
 * - 拡大ルーペ付きコート基準4点指定
 * - BrowserVisionEngine (MediaPipe + 射影変換 + チーム自動色分け) による端末内AI解析
 * - 元動画 × 2D作戦ボード同期再生 ＆ 作戦ボードモードへのワンタップ取り込み
 */

import {
  setupResponsivePitchCanvas,
  drawPitchBackground,
  drawPlayerToken,
  drawBallToken,
  normToCanvas,
  canvasToNorm,
  resolveTeamTheme,
} from "./pitch.js?v=2.5";
import {
  BrowserVisionEngine,
  classifyPlayersByBibMode,
  createInViewportHiddenVideo,
  loadVideoElementSafe,
  seekVideoTo,
} from "./vision_engine.js?v=2.5";

const POINT_LABELS = ["①左奥", "②右奥", "③右手前", "④左手前"];
const POINT_COLORS = ["#ef4444", "#f59e0b", "#10b981", "#3b82f6"];

const REGION_PRESETS = {
  full_court: [
    [0.0, 0.0],
    [1.0, 0.0],
    [1.0, 1.0],
    [0.0, 1.0],
  ],
  left_half: [
    [0.0, 0.0],
    [0.5, 0.0],
    [0.5, 1.0],
    [0.0, 1.0],
  ],
  right_half: [
    [0.5, 0.0],
    [1.0, 0.0],
    [1.0, 1.0],
    [0.5, 1.0],
  ],
  center_zone: [
    [0.25, 0.0],
    [0.75, 0.0],
    [0.75, 1.0],
    [0.25, 1.0],
  ],
};

export class VideoTrackerController {
  constructor(showToast, onExportToBoard) {
    this.showToast = showToast;
    this.onExportToBoard = onExportToBoard;
    this.visionEngine = new BrowserVisionEngine();

    // ローカル動画オブジェクトURLとメタ情報
    this.videoObjectUrl = null;
    this.videoMeta = null;
    this.previewVideoEl = null; // フレーム抽出用オフスクリーンvideo
    this.calibFrameCanvas = document.createElement("canvas"); // 抽出した静止画保持用
    this.hasCalibFrame = false;

    // キャリブレーション4点（正規化座標 0..1）
    this.srcPoints = [
      [0.22, 0.26],
      [0.78, 0.26],
      [0.95, 0.88],
      [0.05, 0.88],
    ];
    this.dstPoints = REGION_PRESETS.full_court.map((p) => [...p]);

    this.draggingSrcIdx = -1;
    this.draggingDstIdx = -1;
    this._dstLayout = null;

    // 対象外スペース（待機場所・ベンチ・観客など）の正規化矩形リスト [{x1, y1, x2, y2}]
    this.calibToolMode = "points"; // "points" | "exclude"
    this.exclusionZones = [];
    this.activeExclusionDraft = null;

    // 解析結果データ
    this.analysisResult = null;
    this.showTrail = true;
    this.showVideoMarkers = true;

    // 同期再生管理
    this.isSyncPlaying = false;
    this.virtualTime = 0.0;
    this.videoPlayable = true;
    this.syncRafId = null;
    this.lastVirtualTick = 0;

    // DOM参照
    this.calibVideoCanvas = document.getElementById("calib-video-canvas");
    this.calibPitchCanvas = document.getElementById("calib-pitch-canvas");
    this.trackedVideo = document.getElementById("tracked-video");
    this.videoOverlayCanvas = document.getElementById("video-overlay-canvas");
    this.trackedPitchCanvas = document.getElementById("tracked-pitch-canvas");

    this._bindEvents();
  }

  _bindEvents() {
    window.addEventListener("resize", () => {
      this._renderCalibCanvases();
      this._renderSyncFrame(this.virtualTime);
    });

    // ファイル選択＆ドラッグドロップ（端末内直接読込）
    const fileInput = document.getElementById("input-video-file");
    fileInput.addEventListener("change", (e) => {
      const file = e.target.files && e.target.files[0];
      if (file) this.loadLocalVideoFile(file);
      e.target.value = "";
    });

    const dropzone = document.getElementById("upload-dropzone");
    dropzone.addEventListener("dragover", (e) => {
      e.preventDefault();
      dropzone.classList.add("dragover");
    });
    dropzone.addEventListener("dragleave", () => dropzone.classList.remove("dragover"));
    dropzone.addEventListener("drop", (e) => {
      e.preventDefault();
      dropzone.classList.remove("dragover");
      const file = e.dataTransfer.files && e.dataTransfer.files[0];
      if (file) this.loadLocalVideoFile(file);
    });

    // STEP 2 操作
    document.getElementById("btn-change-video").addEventListener("click", () => {
      this._setStep(1);
    });

    let frameDebounce = null;
    document.getElementById("slider-calib-frame").addEventListener("input", (e) => {
      const sec = parseFloat(e.target.value) || 0;
      document.getElementById("label-calib-frame-sec").textContent = `${sec.toFixed(1)}秒`;
      clearTimeout(frameDebounce);
      frameDebounce = setTimeout(() => {
        this._captureCalibrationFrame(sec);
      }, 90);
    });

    document.getElementById("select-calib-region").addEventListener("change", (e) => {
      const preset = REGION_PRESETS[e.target.value] || REGION_PRESETS.full_court;
      this.dstPoints = preset.map((p) => [...p]);
      this._renderCalibPitchCanvas();
    });

    // キャリブレーション操作モード切替（コート4点移動 vs 対象外スペース囲み）
    const btnModePoints = document.getElementById("btn-calib-mode-points");
    const btnModeExclude = document.getElementById("btn-calib-mode-exclude");
    const helperTextEl = document.getElementById("calib-helper-text");

    const setCalibMode = (mode) => {
      this.calibToolMode = mode;
      btnModePoints.classList.toggle("active", mode === "points");
      btnModeExclude.classList.toggle("active", mode === "exclude");
      if (mode === "exclude") {
        helperTextEl.innerHTML =
          "奥で待機している子やベンチ・コーチがいる場所を<strong>指でドラッグして四角く囲んでください</strong>（何箇所でも追加OK・赤い斜線内の人は動きから除外されます）。";
      } else {
        helperTextEl.innerHTML =
          "動画上の<strong>①左奥 → ②右奥 → ③右手前 → ④左手前</strong>の4つのマーカーを指で動かしてコートの角に合わせてください。奥の待機スペースは<strong>「🚫 対象外スペースを囲む」</strong>で除外できます。";
      }
      this._renderCalibVideoCanvas();
    };

    btnModePoints.addEventListener("click", () => setCalibMode("points"));
    btnModeExclude.addEventListener("click", () => setCalibMode("exclude"));

    document.getElementById("btn-undo-exclude").addEventListener("click", () => {
      if (this.exclusionZones.length > 0) {
        this.exclusionZones.pop();
        this._renderCalibVideoCanvas();
        this.showToast("直前の対象外スペースを1つ取り消しました");
      }
    });

    document.getElementById("btn-clear-exclude").addEventListener("click", () => {
      if (this.exclusionZones.length > 0) {
        this.exclusionZones = [];
        this._renderCalibVideoCanvas();
        this.showToast("対象外スペースをすべて消去しました");
      }
    });

    // 動画側4点ドラッグ（拡大ルーペ付き）
    this.calibVideoCanvas.addEventListener("pointerdown", (e) => this._onSrcPointerDown(e));
    this.calibVideoCanvas.addEventListener("pointermove", (e) => this._onSrcPointerMove(e));
    this.calibVideoCanvas.addEventListener("pointerup", (e) => this._onSrcPointerUp(e));
    this.calibVideoCanvas.addEventListener("pointercancel", (e) => this._onSrcPointerUp(e));

    // 2Dピッチ側4点ドラッグ
    this.calibPitchCanvas.addEventListener("pointerdown", (e) => this._onDstPointerDown(e));
    this.calibPitchCanvas.addEventListener("pointermove", (e) => this._onDstPointerMove(e));
    this.calibPitchCanvas.addEventListener("pointerup", (e) => this._onDstPointerUp(e));
    this.calibPitchCanvas.addEventListener("pointercancel", (e) => this._onDstPointerUp(e));

    // AI解析開始ボタン
    document.getElementById("btn-start-analyze").addEventListener("click", () => this.startAnalysis());

    // STEP 3 操作
    document.getElementById("btn-back-calib").addEventListener("click", () => {
      this.stopSyncPlayback();
      this._setStep(2);
      setTimeout(() => this._renderCalibCanvases(), 50);
    });

    document.getElementById("chk-show-trail").addEventListener("change", (e) => {
      this.showTrail = e.target.checked;
      this._renderSyncFrame(this.virtualTime);
    });

    document.getElementById("chk-show-video-markers").addEventListener("change", (e) => {
      this.showVideoMarkers = e.target.checked;
      this._renderSyncFrame(this.virtualTime);
    });

    document.getElementById("btn-sync-play").addEventListener("click", () => {
      if (this.isSyncPlaying) this.stopSyncPlayback();
      else this.startSyncPlayback();
    });

    document.getElementById("slider-sync-time").addEventListener("input", (e) => {
      this.stopSyncPlayback();
      const t = parseFloat(e.target.value) || 0;
      this.seekSyncTime(t);
    });

    document.getElementById("select-sync-speed").addEventListener("change", (e) => {
      const spd = parseFloat(e.target.value) || 1.0;
      this.trackedVideo.playbackRate = spd;
    });

    // 作戦ボードへの転送ボタン
    document.getElementById("btn-send-frame-to-board").addEventListener("click", () => {
      this.exportCurrentFrameToBoard();
    });

    document.getElementById("btn-send-motion-to-board").addEventListener("click", () => {
      this.exportFullMotionToBoard();
    });

    // 解析結果画面でのビブス色ワンタップ即時再分類
    const resultBibSel = document.getElementById("select-result-bib-mode");
    if (resultBibSel) {
      resultBibSel.addEventListener("change", (e) => {
        this.reclassifyByBibMode(e.target.value);
      });
    }

    this.trackedVideo.addEventListener("error", () => {
      this.videoPlayable = false;
    });
    this.trackedVideo.addEventListener("loadedmetadata", () => {
      this.videoPlayable = true;
    });
  }

  onTabActivated() {
    this._renderCalibCanvases();
    if (this.analysisResult) {
      this._renderSyncFrame(this.virtualTime);
    }
  }

  _setStep(stepNum) {
    [1, 2, 3].forEach((n) => {
      document.getElementById(`tracker-step-${n}`).classList.toggle("hidden", n !== stepNum);
      document.getElementById(`step-pill-${n}`).classList.toggle("active", n === stepNum);
    });
  }

  /**
   * スマホ・PC内の動画ファイルをサーバー通信なしで直接ブラウザに読み込む
   */
  async loadLocalVideoFile(file) {
    const progWrap = document.getElementById("upload-progress-wrap");
    const progFill = document.getElementById("upload-progress-fill");
    const statusTxt = document.getElementById("upload-status-text");

    const sizeMB = (file.size / (1024 * 1024)).toFixed(1);
    progWrap.classList.remove("hidden");
    progFill.style.width = "35%";
    statusTxt.textContent = `スマホ内で読み込み中: ${file.name} (${sizeMB} MB)...`;

    try {
      if (file.size === 0) {
        throw new Error("動画のデータが空（0バイト）です。iCloud等のクラウド上にある場合は端末にダウンロードしてから選択してください。");
      }

      if (this.videoObjectUrl) {
        URL.revokeObjectURL(this.videoObjectUrl);
      }
      if (this.previewVideoEl) {
        this.previewVideoEl.pause();
        this.previewVideoEl.removeAttribute("src");
        this.previewVideoEl.load();
        this.previewVideoEl.remove();
      }

      const objUrl = URL.createObjectURL(file);
      this.videoObjectUrl = objUrl;

      const vid = createInViewportHiddenVideo();

      await loadVideoElementSafe(vid, objUrl, 60000, (elapsedSec) => {
        statusTxt.textContent = `動画デコーダー準備中: ${file.name} (${sizeMB} MB) - ${elapsedSec}秒経過...`;
      });

      this.previewVideoEl = vid;
      const dur = Math.max(0.5, vid.duration || 12);
      this.videoMeta = {
        width: vid.videoWidth || 1280,
        height: vid.videoHeight || 720,
        duration: dur,
      };

      progFill.style.width = "100%";

      // iPhone Safari で先頭0.0秒が黒フレームになる現象を避けるため 0.05秒 を初期フレームにする
      const initFrameSec = Math.min(0.05, dur * 0.1);
      const frameSlider = document.getElementById("slider-calib-frame");
      frameSlider.max = Math.max(0.2, dur - 0.1).toFixed(1);
      frameSlider.value = "0";
      document.getElementById("label-calib-frame-sec").textContent = "0.0秒";

      document.getElementById("input-start-sec").value = "0";
      document.getElementById("input-end-sec").value = Math.min(12, dur).toFixed(1);

      this._setStep(2);
      await this._captureCalibrationFrame(initFrameSec);
      this._renderCalibPitchCanvas();
      this.showToast("動画を読み込みました！コートの基準4点を合わせてください");
    } catch (err) {
      this.showToast(err.message, true);
    } finally {
      progWrap.classList.add("hidden");
    }
  }

  /**
   * オフスクリーン video から指定秒数のフレームを Canvas にキャプチャする
   */
  async _captureCalibrationFrame(timeSec) {
    if (!this.previewVideoEl) return;
    await seekVideoTo(this.previewVideoEl, timeSec);

    const vw = this.previewVideoEl.videoWidth || 1280;
    const vh = this.previewVideoEl.videoHeight || 720;
    const maxW = 1280;
    const scale = Math.min(1.0, maxW / vw);
    const cw = Math.round(vw * scale);
    const ch = Math.round(vh * scale);

    this.calibFrameCanvas.width = cw;
    this.calibFrameCanvas.height = ch;
    const ctx = this.calibFrameCanvas.getContext("2d");
    ctx.drawImage(this.previewVideoEl, 0, 0, cw, ch);
    this.hasCalibFrame = true;
    this._renderCalibVideoCanvas();
  }

  _renderCalibCanvases() {
    this._renderCalibVideoCanvas();
    this._renderCalibPitchCanvas();
  }

  /**
   * 動画フレームと4点台形ポリゴン（＋ドラッグ中の拡大ルーペ）を描画する
   */
  _renderCalibVideoCanvas() {
    const canvas = this.calibVideoCanvas;
    if (!canvas || canvas.offsetParent === null || !this.hasCalibFrame) return;

    const viewportMaxW = Math.max(240, (window.innerWidth || 375) - 32);
    let availW = canvas.parentElement ? canvas.parentElement.clientWidth : viewportMaxW;
    if (!availW || availW > viewportMaxW) {
      availW = viewportMaxW;
    }

    const imgW = this.calibFrameCanvas.width;
    const imgH = this.calibFrameCanvas.height;
    const imgAspect = imgW / Math.max(1, imgH);
    let cssW = Math.max(220, availW);
    let cssH = Math.round(cssW / imgAspect);

    // 縦撮り動画（9:16）などでも画面高さの56%以内に自動フィットさせて全体が一目で見えるようにする
    const viewportMaxH = Math.max(200, Math.round((window.innerHeight || 667) * 0.56));
    if (cssH > viewportMaxH) {
      cssH = viewportMaxH;
      cssW = Math.round(cssH * imgAspect);
    }

    const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    canvas.style.width = `${cssW}px`;
    canvas.style.height = `${cssH}px`;
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);

    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    ctx.drawImage(this.calibFrameCanvas, 0, 0, cssW, cssH);

    const pts = this.srcPoints.map((p) => ({ x: p[0] * cssW, y: p[1] * cssH }));
    ctx.save();
    ctx.beginPath();
    pts.forEach((pt, idx) => {
      if (idx === 0) ctx.moveTo(pt.x, pt.y);
      else ctx.lineTo(pt.x, pt.y);
    });
    ctx.closePath();
    ctx.fillStyle = "rgba(16, 185, 129, 0.20)";
    ctx.fill();
    ctx.lineWidth = 2.5;
    ctx.strokeStyle = "#34d399";
    ctx.stroke();

    pts.forEach((pt, idx) => {
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, 13, 0, Math.PI * 2);
      ctx.fillStyle = POINT_COLORS[idx];
      ctx.fill();
      ctx.lineWidth = 2.5;
      ctx.strokeStyle = "#ffffff";
      ctx.stroke();

      ctx.font = "700 11px sans-serif";
      ctx.fillStyle = "#ffffff";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(String(idx + 1), pt.x, pt.y);

      ctx.fillStyle = "rgba(15, 23, 42, 0.85)";
      const label = POINT_LABELS[idx];
      const tw = ctx.measureText(label).width + 10;
      const lx = Math.max(tw / 2 + 4, Math.min(cssW - tw / 2 - 4, pt.x));
      const ly = pt.y > 32 ? pt.y - 22 : pt.y + 22;
      ctx.fillRect(lx - tw / 2, ly - 9, tw, 18);
      ctx.fillStyle = "#f8fafc";
      ctx.fillText(label, lx, ly);
    });

    // 対象外スペース（赤斜線ゾーン＋削除ボタン）の描画
    const allZones = [...this.exclusionZones];
    if (this.activeExclusionDraft) {
      allZones.push(this._normalizeDraftRect(this.activeExclusionDraft));
    }

    allZones.forEach((z, zIdx) => {
      const zx = z.x1 * cssW;
      const zy = z.y1 * cssH;
      const zw = (z.x2 - z.x1) * cssW;
      const zh = (z.y2 - z.y1) * cssH;
      if (zw < 3 || zh < 3) return;

      ctx.save();
      ctx.fillStyle = "rgba(239, 68, 68, 0.30)";
      ctx.fillRect(zx, zy, zw, zh);

      // 斜線ハッチング模様
      ctx.beginPath();
      ctx.rect(zx, zy, zw, zh);
      ctx.clip();
      ctx.strokeStyle = "rgba(254, 202, 202, 0.45)";
      ctx.lineWidth = 1.5;
      const step = 14;
      for (let d = -zh; d < zw + zh; d += step) {
        ctx.beginPath();
        ctx.moveTo(zx + d, zy);
        ctx.lineTo(zx + d - zh, zy + zh);
        ctx.stroke();
      }
      ctx.restore();

      // 赤い破線枠
      ctx.save();
      ctx.strokeStyle = "#f87171";
      ctx.lineWidth = 2.2;
      ctx.setLineDash([6, 4]);
      ctx.strokeRect(zx, zy, zw, zh);
      ctx.setLineDash([]);

      // 中央ラベル
      if (zw > 46 && zh > 22) {
        const lbl = "🚫 対象外";
        ctx.font = "700 11px sans-serif";
        const tw = ctx.measureText(lbl).width + 10;
        const cx = zx + zw * 0.5;
        const cy = zy + zh * 0.5;
        ctx.fillStyle = "rgba(127, 29, 29, 0.88)";
        ctx.fillRect(cx - tw * 0.5, cy - 9, tw, 18);
        ctx.fillStyle = "#fef2f2";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(lbl, cx, cy);
      }

      // 確定済みゾーン右上の「✕」削除バッジ
      if (zIdx < this.exclusionZones.length) {
        const bx = Math.min(cssW - 11, Math.max(11, zx + zw - 4));
        const by = Math.min(cssH - 11, Math.max(11, zy + 4));
        ctx.beginPath();
        ctx.arc(bx, by, 10, 0, Math.PI * 2);
        ctx.fillStyle = "#dc2626";
        ctx.fill();
        ctx.lineWidth = 1.8;
        ctx.strokeStyle = "#ffffff";
        ctx.stroke();
        ctx.fillStyle = "#ffffff";
        ctx.font = "700 10px sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText("✕", bx, by + 0.5);
      }
      ctx.restore();
    });

    // スマホ指操作用の拡大ルーペ（4点ドラッグ中のみ）
    if (this.draggingSrcIdx >= 0) {
      const activeNorm = this.srcPoints[this.draggingSrcIdx];
      const loupeR = 52;
      const margin = 12;
      const loupeX = activeNorm[0] < 0.5 ? cssW - loupeR - margin : loupeR + margin;
      const loupeY = loupeR + margin;

      ctx.save();
      ctx.beginPath();
      ctx.arc(loupeX, loupeY, loupeR, 0, Math.PI * 2);
      ctx.clip();

      const zoom = 2.6;
      const srcCenterX = activeNorm[0] * imgW;
      const srcCenterY = activeNorm[1] * imgH;
      const cropW = (loupeR * 2 * (imgW / cssW)) / zoom;
      const cropH = (loupeR * 2 * (imgH / cssH)) / zoom;

      ctx.fillStyle = "#000";
      ctx.fillRect(loupeX - loupeR, loupeY - loupeR, loupeR * 2, loupeR * 2);
      ctx.drawImage(
        this.calibFrameCanvas,
        srcCenterX - cropW / 2,
        srcCenterY - cropH / 2,
        cropW,
        cropH,
        loupeX - loupeR,
        loupeY - loupeR,
        loupeR * 2,
        loupeR * 2
      );

      ctx.strokeStyle = POINT_COLORS[this.draggingSrcIdx];
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(loupeX - 16, loupeY);
      ctx.lineTo(loupeX + 16, loupeY);
      ctx.moveTo(loupeX, loupeY - 16);
      ctx.lineTo(loupeX, loupeY + 16);
      ctx.stroke();
      ctx.restore();

      ctx.beginPath();
      ctx.arc(loupeX, loupeY, loupeR, 0, Math.PI * 2);
      ctx.lineWidth = 3;
      ctx.strokeStyle = "#ffffff";
      ctx.stroke();
    }

    ctx.restore();
  }

  _renderCalibPitchCanvas() {
    const canvas = this.calibPitchCanvas;
    if (!canvas || canvas.offsetParent === null) return;

    const layout = setupResponsivePitchCanvas(canvas, "futsal");
    this._dstLayout = layout;
    const { ctx, cssWidth, cssHeight, rect } = layout;

    drawPitchBackground(ctx, cssWidth, cssHeight, rect, "futsal");

    const pts = this.dstPoints.map((p) => normToCanvas(p[0], p[1], rect));

    ctx.save();
    ctx.beginPath();
    pts.forEach((pt, i) => {
      if (i === 0) ctx.moveTo(pt.x, pt.y);
      else ctx.lineTo(pt.x, pt.y);
    });
    ctx.closePath();
    ctx.fillStyle = "rgba(59, 130, 246, 0.24)";
    ctx.fill();
    ctx.lineWidth = 2.2;
    ctx.strokeStyle = "#93c5fd";
    ctx.stroke();

    pts.forEach((pt, idx) => {
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, 11, 0, Math.PI * 2);
      ctx.fillStyle = POINT_COLORS[idx];
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = "#fff";
      ctx.stroke();

      ctx.font = "700 10px sans-serif";
      ctx.fillStyle = "#fff";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(String(idx + 1), pt.x, pt.y);
    });
    ctx.restore();
  }

  _normalizeDraftRect(draft) {
    return {
      x1: Math.max(0, Math.min(1, Math.min(draft.startX, draft.curX))),
      y1: Math.max(0, Math.min(1, Math.min(draft.startY, draft.curY))),
      x2: Math.max(0, Math.min(1, Math.max(draft.startX, draft.curX))),
      y2: Math.max(0, Math.min(1, Math.max(draft.startY, draft.curY))),
    };
  }

  _onSrcPointerDown(e) {
    if (!this.hasCalibFrame) return;
    const r = this.calibVideoCanvas.getBoundingClientRect();
    const x = e.clientX - r.left;
    const y = e.clientY - r.top;

    // まず既存の対象外ゾーン右上の「✕」削除ボタンのタップ判定（両モード共通でいつでも消せる）
    for (let i = this.exclusionZones.length - 1; i >= 0; i--) {
      const z = this.exclusionZones[i];
      const bx = Math.min(r.width - 11, Math.max(11, z.x2 * r.width - 4));
      const by = Math.min(r.height - 11, Math.max(11, z.y1 * r.height + 4));
      if (Math.hypot(x - bx, y - by) <= 18) {
        this.exclusionZones.splice(i, 1);
        this._renderCalibVideoCanvas();
        this.showToast("対象外スペースを削除しました");
        return;
      }
    }

    if (this.calibToolMode === "exclude") {
      const nx = Math.max(0, Math.min(1, x / r.width));
      const ny = Math.max(0, Math.min(1, y / r.height));
      this.activeExclusionDraft = { startX: nx, startY: ny, curX: nx, curY: ny };
      this.calibVideoCanvas.setPointerCapture(e.pointerId);
      this._renderCalibVideoCanvas();
      return;
    }

    let bestIdx = -1;
    let bestDist = 36;
    this.srcPoints.forEach((p, idx) => {
      const px = p[0] * r.width;
      const py = p[1] * r.height;
      const d = Math.hypot(x - px, y - py);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = idx;
      }
    });

    if (bestIdx >= 0) {
      this.draggingSrcIdx = bestIdx;
      this.calibVideoCanvas.setPointerCapture(e.pointerId);
      this._renderCalibVideoCanvas();
    }
  }

  _onSrcPointerMove(e) {
    const r = this.calibVideoCanvas.getBoundingClientRect();
    const nx = Math.max(0.0, Math.min(1.0, (e.clientX - r.left) / r.width));
    const ny = Math.max(0.0, Math.min(1.0, (e.clientY - r.top) / r.height));

    if (this.activeExclusionDraft) {
      this.activeExclusionDraft.curX = nx;
      this.activeExclusionDraft.curY = ny;
      this._renderCalibVideoCanvas();
      return;
    }

    if (this.draggingSrcIdx < 0) return;
    this.srcPoints[this.draggingSrcIdx] = [nx, ny];
    this._renderCalibVideoCanvas();
  }

  _onSrcPointerUp(e) {
    if (this.activeExclusionDraft) {
      const rectNorm = this._normalizeDraftRect(this.activeExclusionDraft);
      this.activeExclusionDraft = null;
      // 極小の誤タップ（幅・高さ2%未満）は無視し、有効なドラッグのみ追加
      if (rectNorm.x2 - rectNorm.x1 >= 0.02 && rectNorm.y2 - rectNorm.y1 >= 0.02) {
        this.exclusionZones.push(rectNorm);
        this.showToast(`対象外スペースを追加しました（現在 ${this.exclusionZones.length} 箇所）`);
      }
      this._renderCalibVideoCanvas();
      try {
        this.calibVideoCanvas.releasePointerCapture(e.pointerId);
      } catch (_) {}
      return;
    }

    if (this.draggingSrcIdx >= 0) {
      this.draggingSrcIdx = -1;
      this._renderCalibVideoCanvas();
      try {
        this.calibVideoCanvas.releasePointerCapture(e.pointerId);
      } catch (_) {}
    }
  }

  _onDstPointerDown(e) {
    if (!this._dstLayout) return;
    const r = this.calibPitchCanvas.getBoundingClientRect();
    const x = e.clientX - r.left;
    const y = e.clientY - r.top;
    const { rect } = this._dstLayout;

    let bestIdx = -1;
    let bestDist = 32;
    this.dstPoints.forEach((p, idx) => {
      const cp = normToCanvas(p[0], p[1], rect);
      const d = Math.hypot(x - cp.x, y - cp.y);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = idx;
      }
    });

    if (bestIdx >= 0) {
      this.draggingDstIdx = bestIdx;
      this.calibPitchCanvas.setPointerCapture(e.pointerId);
    }
  }

  _onDstPointerMove(e) {
    if (this.draggingDstIdx < 0 || !this._dstLayout) return;
    const r = this.calibPitchCanvas.getBoundingClientRect();
    const norm = canvasToNorm(e.clientX - r.left, e.clientY - r.top, this._dstLayout.rect, true);
    this.dstPoints[this.draggingDstIdx] = [
      Math.max(0, Math.min(1, norm.x)),
      Math.max(0, Math.min(1, norm.y)),
    ];
    this._renderCalibPitchCanvas();
  }

  _onDstPointerUp(e) {
    if (this.draggingDstIdx >= 0) {
      this.draggingDstIdx = -1;
      try {
        this.calibPitchCanvas.releasePointerCapture(e.pointerId);
      } catch (_) {}
    }
  }

  /**
   * スマホブラウザ内AI（MediaPipe）を実行して選手の動きを2Dボードへ変換する
   */
  async startAnalysis() {
    if (!this.videoObjectUrl) return;

    const startSec = Math.max(0, parseFloat(document.getElementById("input-start-sec").value) || 0);
    let endSec = Math.max(startSec + 1, parseFloat(document.getElementById("input-end-sec").value) || 10);
    if (endSec - startSec > 45) {
      endSec = startSec + 45;
      document.getElementById("input-end-sec").value = endSec.toFixed(1);
      this.showToast("スマホのメモリ保護のため解析区間を最大45秒に調整しました");
    }

    const sampleFps = parseFloat(document.getElementById("select-sample-fps").value) || 8;
    const modelKey = document.getElementById("select-ai-model").value || "lite2";
    const enableTiledScan = document.getElementById("chk-tiled-scan").checked;
    const bibMode = document.getElementById("select-bib-mode").value || "auto";
    const filterOutside = document.getElementById("chk-filter-outside").checked;

    const btn = document.getElementById("btn-start-analyze");
    const progWrap = document.getElementById("analyze-progress-wrap");
    const progFill = document.getElementById("analyze-progress-fill");
    const statusTxt = document.getElementById("analyze-status-text");

    btn.disabled = true;
    progWrap.classList.remove("hidden");
    progFill.style.width = "2%";
    statusTxt.textContent = "高精度AIを初期化中...";

    try {
      const result = await this.visionEngine.analyzeVideoInBrowser({
        videoFileUrl: this.videoObjectUrl,
        srcPointsNorm: this.srcPoints,
        dstPointsNorm: this.dstPoints,
        exclusionZonesNorm: this.exclusionZones,
        startSec,
        endSec,
        sampleFps,
        modelKey,
        enableTiledScan,
        bibMode,
        filterOutside,
        onProgress: (pct, msg) => {
          progFill.style.width = `${pct}%`;
          statusTxt.textContent = msg;
        },
      });

      this.analysisResult = result;
      this._setupResultView();
      this.showToast(`AI解析完了！ ${result.players.length}名の動きを2D作戦ボードに変換しました`);
    } catch (err) {
      this.showToast(`解析エラー: ${err.message}`, true);
    } finally {
      btn.disabled = false;
      progWrap.classList.add("hidden");
    }
  }

  _setupResultView() {
    this._setStep(3);
    const res = this.analysisResult;
    const startSec = res.video.start_sec;
    const endSec = res.video.end_sec;

    this.trackedVideo.src = this.videoObjectUrl;
    this.trackedVideo.currentTime = startSec;

    const slider = document.getElementById("slider-sync-time");
    slider.min = startSec.toFixed(2);
    slider.max = endSec.toFixed(2);
    slider.value = startSec.toFixed(2);

    const resultBibSel = document.getElementById("select-result-bib-mode");
    if (resultBibSel) {
      resultBibSel.value = res.bib_mode || "auto";
    }

    this.virtualTime = startSec;
    this._buildPlayerChips();

    setTimeout(() => {
      this.seekSyncTime(startSec);
    }, 80);
  }

  /**
   * AI再解析なしで、指定されたビブス色基準に基づいて全選手のチーム分けと駒色を即時更新する
   */
  reclassifyByBibMode(newBibMode) {
    if (!this.analysisResult || !this.analysisResult.players || this.analysisResult.players.length === 0) return;

    const players = this.analysisResult.players;
    const stats = players.map(
      (p) => p.bib_stat || { medianRgb: [170, 170, 170], vividRgb: [170, 170, 170], vividRatio: 0 }
    );

    const { teams, colorKeys, teamAColor, teamBColor } = classifyPlayersByBibMode(stats, newBibMode);
    this.analysisResult.bib_mode = newBibMode;
    this.analysisResult.team_colors = { A: teamAColor, B: teamBColor };

    const counters = { A: 1, B: 1 };
    players.forEach((p, idx) => {
      p.team = teams[idx];
      p.color_key = colorKeys[idx];
      const num = counters[p.team]++;
      p.number = num;
      p.label = String(num);
    });

    const step2Sel = document.getElementById("select-bib-mode");
    if (step2Sel) step2Sel.value = newBibMode;

    this._buildPlayerChips();
    this._renderSyncFrame(this.virtualTime);
    this.showToast("ビブス色の基準でチーム分けを更新しました");
  }

  _buildPlayerChips() {
    const wrap = document.getElementById("detected-players-chips");
    wrap.innerHTML = "";
    if (!this.analysisResult || this.analysisResult.players.length === 0) {
      wrap.innerHTML = `<span class="muted-hint">選手が検出されませんでした（「高精度モデル」や「拡大マルチ検出」をONにして再試行してみてください）</span>`;
      return;
    }

    const teamColors = this.analysisResult.team_colors || { A: "red", B: "blue" };

    this.analysisResult.players.forEach((p) => {
      const chip = document.createElement("button");
      const updateChipStyle = () => {
        chip.className = "player-chip";
        const theme = resolveTeamTheme(p.team, p.color_key);
        if (!p.visible) {
          chip.classList.add("hidden-player");
          chip.style.background = "";
          chip.style.borderColor = "";
          chip.style.color = "";
          chip.innerHTML = `<span class="jersey-dot" style="background:${p.jersey_color}"></span>#${p.label} (非表示)`;
        } else {
          chip.style.background = "rgba(15, 23, 42, 0.85)";
          chip.style.borderColor = theme.dark;
          chip.style.color = "#f8fafc";
          chip.innerHTML = `<span class="jersey-dot" style="background:${theme.light};border-color:${theme.dark};"></span>#${p.label} (${theme.name})`;
        }
      };

      updateChipStyle();
      chip.addEventListener("click", () => {
        if (p.visible && p.team === "A") {
          p.team = "B";
          p.color_key = teamColors.B;
        } else if (p.visible && p.team === "B") {
          p.visible = false;
        } else {
          p.visible = true;
          p.team = "A";
          p.color_key = teamColors.A;
        }
        updateChipStyle();
        this._renderSyncFrame(this.virtualTime);
      });
      wrap.appendChild(chip);
    });
  }

  seekSyncTime(targetSec) {
    if (!this.analysisResult) return;
    const { start_sec, end_sec } = this.analysisResult.video;
    const clamped = Math.max(start_sec, Math.min(end_sec, targetSec));
    this.virtualTime = clamped;

    if (this.videoPlayable && Math.abs(this.trackedVideo.currentTime - clamped) > 0.08) {
      try {
        this.trackedVideo.currentTime = clamped;
      } catch (_) {}
    }

    document.getElementById("slider-sync-time").value = clamped.toFixed(2);
    const relCur = (clamped - start_sec).toFixed(1);
    const relDur = (end_sec - start_sec).toFixed(1);
    document.getElementById("label-sync-time").textContent = `${relCur}s / ${relDur}s`;
    this._renderSyncFrame(clamped);
  }

  startSyncPlayback() {
    if (!this.analysisResult) return;
    const { start_sec, end_sec } = this.analysisResult.video;
    if (this.virtualTime >= end_sec - 0.05) {
      this.seekSyncTime(start_sec);
    }

    const spd = parseFloat(document.getElementById("select-sync-speed").value) || 1.0;
    this.isSyncPlaying = true;
    document.getElementById("btn-sync-play").textContent = "⏸ 一時停止";
    this.lastVirtualTick = performance.now();

    if (this.videoPlayable) {
      this.trackedVideo.playbackRate = spd;
      this.trackedVideo.play().catch(() => {
        this.videoPlayable = false;
      });
    }

    const loop = (now) => {
      if (!this.isSyncPlaying) return;
      const dt = (now - this.lastVirtualTick) / 1000;
      this.lastVirtualTick = now;

      if (this.videoPlayable && !this.trackedVideo.paused) {
        this.virtualTime = this.trackedVideo.currentTime;
      } else {
        this.virtualTime += dt * spd;
      }

      if (this.virtualTime >= end_sec) {
        this.virtualTime = end_sec;
        this.seekSyncTime(end_sec);
        this.stopSyncPlayback();
        return;
      }

      document.getElementById("slider-sync-time").value = this.virtualTime.toFixed(2);
      const relCur = Math.max(0, this.virtualTime - start_sec).toFixed(1);
      const relDur = (end_sec - start_sec).toFixed(1);
      document.getElementById("label-sync-time").textContent = `${relCur}s / ${relDur}s`;

      this._renderSyncFrame(this.virtualTime);
      this.syncRafId = requestAnimationFrame(loop);
    };

    this.syncRafId = requestAnimationFrame(loop);
  }

  stopSyncPlayback() {
    if (this.syncRafId) {
      cancelAnimationFrame(this.syncRafId);
      this.syncRafId = null;
    }
    this.isSyncPlaying = false;
    document.getElementById("btn-sync-play").textContent = "▶ 同期再生";
    if (!this.trackedVideo.paused) {
      try {
        this.trackedVideo.pause();
      } catch (_) {}
    }
  }

  _samplePositionsAtTime(timeSec) {
    const res = this.analysisResult;
    const ts = res.timestamps;
    if (!ts || ts.length === 0) return { players: [], ball: null, stepIndex: 0 };

    let i0 = 0;
    let i1 = 0;
    let t = 0.0;

    if (timeSec <= ts[0]) {
      i0 = 0;
      i1 = 0;
    } else if (timeSec >= ts[ts.length - 1]) {
      i0 = ts.length - 1;
      i1 = ts.length - 1;
    } else {
      for (let i = 0; i < ts.length - 1; i++) {
        if (timeSec >= ts[i] && timeSec <= ts[i + 1]) {
          i0 = i;
          i1 = i + 1;
          const span = ts[i + 1] - ts[i];
          t = span > 1e-5 ? (timeSec - ts[i]) / span : 0;
          break;
        }
      }
    }

    const activePlayers = [];
    res.players.forEach((p) => {
      if (!p.visible) return;
      const p0 = p.positions[i0];
      const p1 = p.positions[i1];
      const pos = this._lerpPoint(p0, p1, t);
      if (pos) {
        activePlayers.push({
          player: p,
          x: pos.x,
          y: pos.y,
          vx: pos.vx,
          vy: pos.vy,
        });
      }
    });

    const b0 = res.ball ? res.ball[i0] : null;
    const b1 = res.ball ? res.ball[i1] : null;
    const ballPos = this._lerpPoint(b0, b1, t);

    return {
      players: activePlayers,
      ball: ballPos,
      stepIndex: i0,
    };
  }

  _lerpPoint(a, b, t) {
    if (a && b) {
      return {
        x: a.x + (b.x - a.x) * t,
        y: a.y + (b.y - a.y) * t,
        vx: a.vx + (b.vx - a.vx) * t,
        vy: a.vy + (b.vy - a.vy) * t,
      };
    }
    return a || b || null;
  }

  _renderSyncFrame(timeSec) {
    if (!this.analysisResult) return;
    if (!this.trackedPitchCanvas || this.trackedPitchCanvas.offsetParent === null) return;

    const layout = setupResponsivePitchCanvas(this.trackedPitchCanvas, "futsal");
    const { ctx, cssWidth, cssHeight, rect } = layout;

    drawPitchBackground(ctx, cssWidth, cssHeight, rect, "futsal");

    const sampled = this._samplePositionsAtTime(timeSec);
    const tokenR = Math.max(10, Math.min(20, Math.round(cssWidth * 0.028)));
    const ballR = Math.max(9, Math.round(tokenR * 0.74));

    if (this.showTrail) {
      const fps = this.analysisResult.video.sample_fps || 8;
      const trailSteps = Math.max(3, Math.round(fps * 1.8));
      const endStep = sampled.stepIndex;
      const startStep = Math.max(0, endStep - trailSteps);

      // 選手のビブス色移動軌跡
      this.analysisResult.players.forEach((p) => {
        if (!p.visible) return;
        const trailPts = [];
        for (let s = startStep; s <= endStep; s++) {
          const pt = p.positions[s];
          if (pt) trailPts.push(normToCanvas(pt.x, pt.y, rect));
        }
        const curEntry = sampled.players.find((item) => item.player.id === p.id);
        if (curEntry) {
          trailPts.push(normToCanvas(curEntry.x, curEntry.y, rect));
        }

        if (trailPts.length >= 2) {
          const theme = resolveTeamTheme(p.team, p.color_key);
          ctx.save();
          ctx.beginPath();
          trailPts.forEach((tp, idx) => {
            if (idx === 0) ctx.moveTo(tp.x, tp.y);
            else ctx.lineTo(tp.x, tp.y);
          });
          ctx.strokeStyle = theme.stroke;
          ctx.lineWidth = 2.6;
          ctx.lineCap = "round";
          ctx.lineJoin = "round";
          ctx.stroke();
          ctx.restore();
        }
      });

      // サッカーボールの移動軌跡（白い点線パスライン）
      if (this.analysisResult.ball) {
        const ballTrail = [];
        for (let s = startStep; s <= endStep; s++) {
          const bpt = this.analysisResult.ball[s];
          if (bpt) ballTrail.push(normToCanvas(bpt.x, bpt.y, rect));
        }
        if (sampled.ball) {
          ballTrail.push(normToCanvas(sampled.ball.x, sampled.ball.y, rect));
        }
        if (ballTrail.length >= 2) {
          ctx.save();
          ctx.beginPath();
          ballTrail.forEach((bp, idx) => {
            if (idx === 0) ctx.moveTo(bp.x, bp.y);
            else ctx.lineTo(bp.x, bp.y);
          });
          ctx.strokeStyle = "rgba(255, 255, 255, 0.85)";
          ctx.lineWidth = 2.2;
          ctx.setLineDash([5, 4]);
          ctx.stroke();
          ctx.restore();
        }
      }
    }

    sampled.players.forEach((entry) => {
      const cp = normToCanvas(entry.x, entry.y, rect);
      drawPlayerToken(
        ctx,
        cp.x,
        cp.y,
        tokenR,
        entry.player.team,
        entry.player.label,
        false,
        1.0,
        entry.player.color_key
      );
    });

    if (sampled.ball) {
      const bp = normToCanvas(sampled.ball.x, sampled.ball.y, rect);
      drawBallToken(ctx, bp.x, bp.y, ballR, false);
    }

    this._renderVideoOverlay(sampled);
  }

  _renderVideoOverlay(sampled) {
    const overlay = this.videoOverlayCanvas;
    const vid = this.trackedVideo;
    if (!overlay || !vid) return;

    const box = overlay.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    overlay.width = Math.max(1, Math.round(box.width * dpr));
    overlay.height = Math.max(1, Math.round(box.height * dpr));
    const ctx = overlay.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, box.width, box.height);

    if (!this.showVideoMarkers || !this.analysisResult) return;

    const vw = this.analysisResult.video.width || 1280;
    const vh = this.analysisResult.video.height || 720;
    const containerAspect = box.width / Math.max(1, box.height);
    const videoAspect = vw / vh;

    let drawW, drawH, offsetX, offsetY;
    if (videoAspect > containerAspect) {
      drawW = box.width;
      drawH = box.width / videoAspect;
      offsetX = 0;
      offsetY = (box.height - drawH) * 0.5;
    } else {
      drawH = box.height;
      drawW = box.height * videoAspect;
      offsetX = (box.width - drawW) * 0.5;
      offsetY = 0;
    }

    // 設定された対象外スペースを元動画プレビュー上にも薄くガイド表示
    if (this.exclusionZones && this.exclusionZones.length > 0) {
      this.exclusionZones.forEach((z) => {
        const zx = offsetX + z.x1 * drawW;
        const zy = offsetY + z.y1 * drawH;
        const zw = (z.x2 - z.x1) * drawW;
        const zh = (z.y2 - z.y1) * drawH;
        ctx.save();
        ctx.fillStyle = "rgba(239, 68, 68, 0.16)";
        ctx.fillRect(zx, zy, zw, zh);
        ctx.strokeStyle = "rgba(248, 113, 113, 0.65)";
        ctx.lineWidth = 1.5;
        ctx.setLineDash([5, 4]);
        ctx.strokeRect(zx, zy, zw, zh);
        ctx.restore();
      });
    }

    sampled.players.forEach((entry) => {
      const fx = offsetX + entry.vx * drawW;
      const fy = offsetY + entry.vy * drawH;
      const theme = resolveTeamTheme(entry.player.team, entry.player.color_key);

      ctx.save();
      ctx.beginPath();
      ctx.ellipse(fx, fy, 14, 6, 0, 0, Math.PI * 2);
      ctx.strokeStyle = theme.light;
      ctx.lineWidth = 2.5;
      ctx.stroke();

      ctx.fillStyle = theme.dark;
      ctx.beginPath();
      ctx.arc(fx, fy - 14, 9, 0, Math.PI * 2);
      ctx.fill();
      ctx.lineWidth = 1.4;
      ctx.strokeStyle = theme.border;
      ctx.stroke();

      ctx.fillStyle = theme.text;
      ctx.font = "700 10px sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(entry.player.label, fx, fy - 14);
      ctx.restore();
    });

    // 元動画上の検出ボール位置にもサッカーボール⚽マークを表示
    if (sampled.ball) {
      const bvx = offsetX + sampled.ball.vx * drawW;
      const bvy = offsetY + sampled.ball.vy * drawH;
      ctx.save();
      ctx.beginPath();
      ctx.arc(bvx, bvy, 14, 0, Math.PI * 2);
      ctx.strokeStyle = "#fde047";
      ctx.lineWidth = 2;
      ctx.setLineDash([4, 3]);
      ctx.stroke();
      ctx.setLineDash([]);
      drawBallToken(ctx, bvx, bvy, 9, false);
      ctx.restore();
    }
  }

  exportCurrentFrameToBoard() {
    if (!this.analysisResult) return;
    this.stopSyncPlayback();
    const sampled = this._samplePositionsAtTime(this.virtualTime);
    if (sampled.players.length === 0) {
      this.showToast("このフレームには表示中の選手がいません", true);
      return;
    }

    const players = sampled.players.map((e) => ({
      id: e.player.id,
      team: e.player.team,
      label: e.player.label,
      colorKey: e.player.color_key || null,
    }));

    const positions = {};
    sampled.players.forEach((e) => {
      positions[e.player.id] = {
        x: Math.max(0.02, Math.min(0.98, e.x)),
        y: Math.max(0.02, Math.min(0.98, e.y)),
      };
    });

    const ball = sampled.ball
      ? { x: Math.max(0.02, Math.min(0.98, sampled.ball.x)), y: Math.max(0.02, Math.min(0.98, sampled.ball.y)) }
      : { x: 0.5, y: 0.5 };

    const relSec = (this.virtualTime - this.analysisResult.video.start_sec).toFixed(1);
    const scenes = [
      {
        positions,
        ball,
        drawings: [],
        note: `動画 ${relSec}秒時点の配置（ここから理想の動きを再現できます）`,
      },
    ];

    this.onExportToBoard({ players, scenes, pitchType: "futsal" });
  }

  exportFullMotionToBoard() {
    if (!this.analysisResult) return;
    this.stopSyncPlayback();

    const res = this.analysisResult;
    const visiblePlayers = res.players.filter((p) => p.visible);
    if (visiblePlayers.length === 0) {
      this.showToast("表示ONになっている選手がいません", true);
      return;
    }

    const startSec = res.video.start_sec;
    const endSec = res.video.end_sec;
    const totalDur = Math.max(1.0, endSec - startSec);

    const interval = Math.max(1.0, totalDur / 14);
    const sampleTimes = [];
    for (let t = startSec; t < endSec - 0.2; t += interval) {
      sampleTimes.push(t);
    }
    sampleTimes.push(endSec);

    const fallbackPos = {};
    visiblePlayers.forEach((p) => {
      const firstValid = p.positions.find((pt) => pt !== null);
      fallbackPos[p.id] = firstValid ? { x: firstValid.x, y: firstValid.y } : { x: 0.5, y: 0.5 };
    });

    let lastBall = { x: 0.5, y: 0.5 };
    const firstBall = res.ball ? res.ball.find((b) => b !== null) : null;
    if (firstBall) lastBall = { x: firstBall.x, y: firstBall.y };

    const scenes = sampleTimes.map((tSec, idx) => {
      const sampled = this._samplePositionsAtTime(tSec);
      const positions = {};

      visiblePlayers.forEach((p) => {
        const hit = sampled.players.find((item) => item.player.id === p.id);
        if (hit) {
          const clamped = {
            x: Math.max(0.02, Math.min(0.98, hit.x)),
            y: Math.max(0.02, Math.min(0.98, hit.y)),
          };
          positions[p.id] = clamped;
          fallbackPos[p.id] = clamped;
        } else {
          positions[p.id] = { ...fallbackPos[p.id] };
        }
      });

      if (sampled.ball) {
        lastBall = {
          x: Math.max(0.02, Math.min(0.98, sampled.ball.x)),
          y: Math.max(0.02, Math.min(0.98, sampled.ball.y)),
        };
      }

      const relSec = (tSec - startSec).toFixed(1);
      return {
        positions,
        ball: { ...lastBall },
        drawings: [],
        note: `動画 ${relSec}秒 (シーン ${idx + 1})`,
      };
    });

    const roster = visiblePlayers.map((p) => ({
      id: p.id,
      team: p.team,
      label: p.label,
      colorKey: p.color_key || null,
    }));

    this.onExportToBoard({ players: roster, scenes, pitchType: "futsal" });
  }
}
