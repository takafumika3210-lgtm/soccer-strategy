/**
 * board.js
 * 作戦ボードモード（5対5などの場面再現・反省・キーフレーム録画＆アニメーション再生）
 */

import {
  setupResponsivePitchCanvas,
  drawPitchBackground,
  drawPlayerToken,
  drawBallToken,
  drawTacticalStroke,
  drawArrowHead,
  normToCanvas,
  canvasToNorm,
  resolveTeamTheme,
} from "./pitch.js?v=2.5";

const STORAGE_KEY = "soccer_tactical_board_v1";

/**
 * 初期フォーメーションプリセット定義（正規化座標 0.0〜1.0）
 */
const PRESETS = {
  "5v5_diamond": {
    pitchType: "futsal",
    ball: { x: 0.22, y: 0.50 },
    players: [
      // 赤チーム（攻撃ダイヤモンド + GK）
      { id: "A1", team: "A", label: "GK", x: 0.06, y: 0.50 },
      { id: "A2", team: "A", label: "2", x: 0.22, y: 0.50 },
      { id: "A3", team: "A", label: "3", x: 0.38, y: 0.20 },
      { id: "A4", team: "A", label: "4", x: 0.38, y: 0.80 },
      { id: "A5", team: "A", label: "5", x: 0.62, y: 0.50 },
      // 青チーム（守備ボックス + GK）
      { id: "B1", team: "B", label: "GK", x: 0.94, y: 0.50 },
      { id: "B2", team: "B", label: "2", x: 0.52, y: 0.36 },
      { id: "B3", team: "B", label: "3", x: 0.52, y: 0.64 },
      { id: "B4", team: "B", label: "4", x: 0.74, y: 0.33 },
      { id: "B5", team: "B", label: "5", x: 0.74, y: 0.67 },
    ],
  },
  "5v5_press": {
    pitchType: "futsal",
    ball: { x: 0.16, y: 0.32 },
    players: [
      { id: "A1", team: "A", label: "GK", x: 0.06, y: 0.50 },
      { id: "A2", team: "A", label: "2", x: 0.16, y: 0.30 },
      { id: "A3", team: "A", label: "3", x: 0.18, y: 0.72 },
      { id: "A4", team: "A", label: "4", x: 0.44, y: 0.46 },
      { id: "A5", team: "A", label: "5", x: 0.70, y: 0.25 },
      { id: "B1", team: "B", label: "GK", x: 0.94, y: 0.50 },
      { id: "B2", team: "B", label: "2", x: 0.25, y: 0.36 },
      { id: "B3", team: "B", label: "3", x: 0.28, y: 0.66 },
      { id: "B4", team: "B", label: "4", x: 0.49, y: 0.50 },
      { id: "B5", team: "B", label: "5", x: 0.75, y: 0.34 },
    ],
  },
  "5v5_kickoff": {
    pitchType: "futsal",
    ball: { x: 0.50, y: 0.50 },
    players: [
      { id: "A1", team: "A", label: "GK", x: 0.06, y: 0.50 },
      { id: "A2", team: "A", label: "2", x: 0.26, y: 0.50 },
      { id: "A3", team: "A", label: "3", x: 0.42, y: 0.24 },
      { id: "A4", team: "A", label: "4", x: 0.42, y: 0.76 },
      { id: "A5", team: "A", label: "5", x: 0.48, y: 0.50 },
      { id: "B1", team: "B", label: "GK", x: 0.94, y: 0.50 },
      { id: "B2", team: "B", label: "2", x: 0.58, y: 0.36 },
      { id: "B3", team: "B", label: "3", x: 0.58, y: 0.64 },
      { id: "B4", team: "B", label: "4", x: 0.76, y: 0.30 },
      { id: "B5", team: "B", label: "5", x: 0.76, y: 0.70 },
    ],
  },
  "6v6_basic": {
    pitchType: "futsal",
    ball: { x: 0.34, y: 0.50 },
    players: [
      { id: "A1", team: "A", label: "GK", x: 0.06, y: 0.50 },
      { id: "A2", team: "A", label: "2", x: 0.22, y: 0.32 },
      { id: "A3", team: "A", label: "3", x: 0.22, y: 0.68 },
      { id: "A4", team: "A", label: "4", x: 0.35, y: 0.50 },
      { id: "A5", team: "A", label: "5", x: 0.56, y: 0.24 },
      { id: "A6", team: "A", label: "6", x: 0.56, y: 0.76 },
      { id: "B1", team: "B", label: "GK", x: 0.94, y: 0.50 },
      { id: "B2", team: "B", label: "2", x: 0.46, y: 0.42 },
      { id: "B3", team: "B", label: "3", x: 0.46, y: 0.62 },
      { id: "B4", team: "B", label: "4", x: 0.64, y: 0.50 },
      { id: "B5", team: "B", label: "5", x: 0.78, y: 0.30 },
      { id: "B6", team: "B", label: "6", x: 0.78, y: 0.70 },
    ],
  },
  "8v8_basic": {
    pitchType: "full",
    ball: { x: 0.36, y: 0.50 },
    players: [
      { id: "A1", team: "A", label: "GK", x: 0.05, y: 0.50 },
      { id: "A2", team: "A", label: "2", x: 0.20, y: 0.22 },
      { id: "A3", team: "A", label: "3", x: 0.18, y: 0.50 },
      { id: "A4", team: "A", label: "4", x: 0.20, y: 0.78 },
      { id: "A5", team: "A", label: "5", x: 0.37, y: 0.50 },
      { id: "A6", team: "A", label: "6", x: 0.46, y: 0.20 },
      { id: "A7", team: "A", label: "7", x: 0.46, y: 0.80 },
      { id: "A8", team: "A", label: "8", x: 0.65, y: 0.50 },
      { id: "B1", team: "B", label: "GK", x: 0.95, y: 0.50 },
      { id: "B2", team: "B", label: "2", x: 0.80, y: 0.25 },
      { id: "B3", team: "B", label: "3", x: 0.82, y: 0.50 },
      { id: "B4", team: "B", label: "4", x: 0.80, y: 0.75 },
      { id: "B5", team: "B", label: "5", x: 0.64, y: 0.36 },
      { id: "B6", team: "B", label: "6", x: 0.64, y: 0.64 },
      { id: "B7", team: "B", label: "7", x: 0.50, y: 0.30 },
      { id: "B8", team: "B", label: "8", x: 0.50, y: 0.70 },
    ],
  },
  "11v11_442": {
    pitchType: "full",
    ball: { x: 0.35, y: 0.50 },
    players: [
      { id: "A1", team: "A", label: "1", x: 0.05, y: 0.50 },
      { id: "A2", team: "A", label: "2", x: 0.20, y: 0.16 },
      { id: "A3", team: "A", label: "3", x: 0.18, y: 0.38 },
      { id: "A4", team: "A", label: "4", x: 0.18, y: 0.62 },
      { id: "A5", team: "A", label: "5", x: 0.20, y: 0.84 },
      { id: "A6", team: "A", label: "6", x: 0.38, y: 0.18 },
      { id: "A7", team: "A", label: "7", x: 0.36, y: 0.39 },
      { id: "A8", team: "A", label: "8", x: 0.36, y: 0.61 },
      { id: "A9", team: "A", label: "9", x: 0.38, y: 0.82 },
      { id: "A10", team: "A", label: "10", x: 0.58, y: 0.38 },
      { id: "A11", team: "A", label: "11", x: 0.58, y: 0.62 },
      { id: "B1", team: "B", label: "1", x: 0.95, y: 0.50 },
      { id: "B2", team: "B", label: "2", x: 0.80, y: 0.16 },
      { id: "B3", team: "B", label: "3", x: 0.82, y: 0.38 },
      { id: "B4", team: "B", label: "4", x: 0.82, y: 0.62 },
      { id: "B5", team: "B", label: "5", x: 0.80, y: 0.84 },
      { id: "B6", team: "B", label: "6", x: 0.68, y: 0.50 },
      { id: "B7", team: "B", label: "7", x: 0.60, y: 0.30 },
      { id: "B8", team: "B", label: "8", x: 0.60, y: 0.70 },
      { id: "B9", team: "B", label: "9", x: 0.46, y: 0.20 },
      { id: "B10", team: "B", label: "10", x: 0.44, y: 0.50 },
      { id: "B11", team: "B", label: "11", x: 0.46, y: 0.80 },
    ],
  },
};

export class TacticalBoardController {
  constructor(showToast) {
    this.showToast = showToast;
    this.canvas = document.getElementById("tactical-canvas");

    // ボード状態
    this.pitchType = "futsal";
    this.roster = []; // [{ id, team, label }] 全シーン共通の選手名簿
    this.scenes = []; // [{ positions: { [id]: {x,y} }, ball: {x,y}, drawings: [], note: "" }]
    this.currentSceneIdx = 0;

    // UI操作状態
    this.activeTool = "move"; // "move" | "pass" | "run" | "free"
    this.selectedTokenId = null; // "BALL" または player.id
    this.draggingTokenId = null;
    this.activeStroke = null;
    this.showGhost = true;

    // アニメーション再生状態
    this.isPlaying = false;
    this.animProgress = 0.0; // 0.0 〜 (scenes.length - 1)
    this.playSpeed = 1.0;
    this.lastRafTime = 0;
    this.rafId = null;

    this._lastLayout = null;
    this._initState();
    this._bindEvents();
    this.render();
  }

  _initState() {
    // ローカルストレージから復元を試みる
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (parsed && Array.isArray(parsed.scenes) && parsed.scenes.length > 0 && Array.isArray(parsed.roster)) {
          this.pitchType = parsed.pitchType || "futsal";
          this.roster = parsed.roster;
          this.scenes = parsed.scenes;
          this.currentSceneIdx = 0;
          this.animProgress = 0;
          document.getElementById("select-pitch-type").value = this.pitchType;
          this._syncUI();
          return;
        }
      }
    } catch (_) {
      // 破損時は初期プリセットを使用
    }
    this.applyPreset("5v5_diamond", false);
  }

  saveToLocal() {
    try {
      const data = {
        pitchType: this.pitchType,
        roster: this.roster,
        scenes: this.scenes,
      };
      localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
    } catch (_) {
      // ストレージ上限等は無視
    }
  }

  /**
   * 指定したプリセット配置でボードを初期化する
   */
  applyPreset(presetKey, notify = true) {
    this.stopPlayback();
    const preset = PRESETS[presetKey] || PRESETS["5v5_diamond"];
    this.pitchType = preset.pitchType;
    document.getElementById("select-pitch-type").value = this.pitchType;

    this.roster = preset.players.map((p) => ({
      id: p.id,
      team: p.team,
      label: p.label,
    }));

    const positions = {};
    preset.players.forEach((p) => {
      positions[p.id] = { x: p.x, y: p.y };
    });

    this.scenes = [
      {
        positions,
        ball: { x: preset.ball.x, y: preset.ball.y },
        drawings: [],
        note: "",
      },
    ];
    this.currentSceneIdx = 0;
    this.animProgress = 0;
    this.selectedTokenId = null;

    this.saveToLocal();
    this._syncUI();
    this.render();
    if (notify) {
      this.showToast("初期配置をセットしました");
    }
  }

  /**
   * 動画AI解析モードから現在の1フレームまたは一連の動きをインポートする
   */
  importFromTrackerData({ players, scenes, pitchType = "futsal" }) {
    this.stopPlayback();
    this.pitchType = pitchType;
    document.getElementById("select-pitch-type").value = this.pitchType;

    this.roster = players.map((p) => ({
      id: p.id,
      team: p.team,
      label: p.label,
      colorKey: p.colorKey || null,
    }));
    this.scenes = scenes;
    this.currentSceneIdx = 0;
    this.animProgress = 0;
    this.selectedTokenId = null;

    this.saveToLocal();
    this._syncUI();
    this.render();
  }

  _bindEvents() {
    // ウィンドウリサイズ対応
    window.addEventListener("resize", () => this.render());

    // プリセット＆コート種類
    document.getElementById("btn-apply-preset").addEventListener("click", () => {
      const key = document.getElementById("select-preset").value;
      this.applyPreset(key, true);
    });

    document.getElementById("select-pitch-type").addEventListener("change", (e) => {
      this.pitchType = e.target.value;
      this.saveToLocal();
      this.render();
    });

    // 描画ツール切替
    document.querySelectorAll(".draw-toolbar .tool-btn[data-tool]").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll(".draw-toolbar .tool-btn[data-tool]").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        this.activeTool = btn.dataset.tool;
      });
    });

    document.getElementById("btn-undo-draw").addEventListener("click", () => {
      const scene = this.scenes[this.currentSceneIdx];
      if (scene && scene.drawings.length > 0) {
        scene.drawings.pop();
        this.saveToLocal();
        this.render();
      }
    });

    document.getElementById("btn-clear-draw").addEventListener("click", () => {
      const scene = this.scenes[this.currentSceneIdx];
      if (scene && scene.drawings.length > 0) {
        scene.drawings = [];
        this.saveToLocal();
        this.render();
      }
    });

    document.getElementById("chk-show-ghost").addEventListener("change", (e) => {
      this.showGhost = e.target.checked;
      this.render();
    });

    // Canvas Pointer Events（スマホタッチ＆PCマウス共通）
    this.canvas.addEventListener("pointerdown", (e) => this._onPointerDown(e));
    this.canvas.addEventListener("pointermove", (e) => this._onPointerMove(e));
    this.canvas.addEventListener("pointerup", (e) => this._onPointerUp(e));
    this.canvas.addEventListener("pointercancel", (e) => this._onPointerUp(e));

    // シーン追加・削除・タイムライン再生
    document.getElementById("btn-add-scene").addEventListener("click", () => this.addNextScene());
    document.getElementById("btn-delete-scene").addEventListener("click", () => this.deleteCurrentScene());

    document.getElementById("btn-play-board").addEventListener("click", () => {
      if (this.isPlaying) this.stopPlayback();
      else this.startPlayback();
    });

    document.getElementById("btn-first-scene").addEventListener("click", () => {
      this.stopPlayback();
      this.selectScene(0);
    });

    document.getElementById("btn-prev-scene").addEventListener("click", () => {
      this.stopPlayback();
      this.selectScene(Math.max(0, this.currentSceneIdx - 1));
    });

    document.getElementById("btn-next-scene").addEventListener("click", () => {
      this.stopPlayback();
      this.selectScene(Math.min(this.scenes.length - 1, this.currentSceneIdx + 1));
    });

    document.getElementById("board-timeline-slider").addEventListener("input", (e) => {
      this.stopPlayback();
      const val = parseFloat(e.target.value) || 0;
      this.animProgress = val;
      this.currentSceneIdx = Math.round(val);
      this._updateSceneHeaderOnly();
      this.render(true);
    });

    document.getElementById("select-board-speed").addEventListener("change", (e) => {
      this.playSpeed = parseFloat(e.target.value) || 1.0;
    });

    // シーン反省メモ
    document.getElementById("input-scene-note").addEventListener("input", (e) => {
      const scene = this.scenes[this.currentSceneIdx];
      if (scene) {
        scene.note = e.target.value;
        this.saveToLocal();
        this._updateNoteOverlay(scene.note);
      }
    });

    // 選手ラベル編集・追加・削除
    document.getElementById("input-token-label").addEventListener("input", (e) => {
      if (!this.selectedTokenId || this.selectedTokenId === "BALL") return;
      const p = this.roster.find((item) => item.id === this.selectedTokenId);
      if (p) {
        p.label = e.target.value;
        this.saveToLocal();
        this.render();
      }
    });

    document.getElementById("btn-switch-token-team").addEventListener("click", () => {
      if (!this.selectedTokenId || this.selectedTokenId === "BALL") return;
      const p = this.roster.find((item) => item.id === this.selectedTokenId);
      if (p) {
        p.team = p.team === "A" ? "B" : "A";
        p.colorKey = null;
        this.saveToLocal();
        this._updateTokenEditorUI();
        this.render();
      }
    });

    document.getElementById("btn-delete-token").addEventListener("click", () => {
      if (!this.selectedTokenId || this.selectedTokenId === "BALL") return;
      const targetId = this.selectedTokenId;
      this.roster = this.roster.filter((p) => p.id !== targetId);
      this.scenes.forEach((sc) => {
        delete sc.positions[targetId];
      });
      this.selectedTokenId = null;
      this.saveToLocal();
      this._updateTokenEditorUI();
      this.render();
    });

    document.getElementById("btn-add-red").addEventListener("click", () => this.addPlayer("A"));
    document.getElementById("btn-add-blue").addEventListener("click", () => this.addPlayer("B"));
    document.getElementById("btn-reset-ball").addEventListener("click", () => {
      const sc = this.scenes[this.currentSceneIdx];
      if (sc) {
        sc.ball = { x: 0.5, y: 0.5 };
        this.saveToLocal();
        this.render();
      }
    });

    // JSONエクスポート・インポート・新規リセット
    document.getElementById("btn-export-json").addEventListener("click", () => this.exportJSON());
    document.getElementById("input-import-json").addEventListener("change", (e) => this.importJSON(e));
    document.getElementById("btn-new-board").addEventListener("click", () => {
      const key = document.getElementById("select-preset").value;
      this.applyPreset(key, true);
    });
  }

  addPlayer(team) {
    this.stopPlayback();
    const sameTeam = this.roster.filter((p) => p.team === team);
    const nextNum = sameTeam.length + 1;
    const newId = `${team}_${Date.now().toString(36)}`;
    this.roster.push({ id: newId, team, label: String(nextNum) });

    // 全シーンに初期位置を登録
    const defaultX = team === "A" ? 0.30 : 0.70;
    const defaultY = 0.25 + ((nextNum * 0.13) % 0.55);
    this.scenes.forEach((sc) => {
      sc.positions[newId] = { x: defaultX, y: defaultY };
    });

    this.selectedTokenId = newId;
    this.saveToLocal();
    this._updateTokenEditorUI();
    this.render();
  }

  addNextScene() {
    this.stopPlayback();
    const cur = this.scenes[this.currentSceneIdx];
    const clonedPositions = {};
    Object.keys(cur.positions).forEach((k) => {
      clonedPositions[k] = { x: cur.positions[k].x, y: cur.positions[k].y };
    });

    const newScene = {
      positions: clonedPositions,
      ball: { x: cur.ball.x, y: cur.ball.y },
      drawings: [],
      note: "",
    };

    // 現在のシーンの直後に挿入
    this.scenes.splice(this.currentSceneIdx + 1, 0, newScene);
    this.currentSceneIdx += 1;
    this.animProgress = this.currentSceneIdx;

    this.saveToLocal();
    this._syncUI();
    this.render();
    this.showToast(`シーン ${this.currentSceneIdx + 1} を追加しました。選手やボールを次の位置へ動かしてください`);
  }

  deleteCurrentScene() {
    this.stopPlayback();
    if (this.scenes.length <= 1) {
      this.showToast("これ以上シーンを削除できません（最低1シーン必要です）", true);
      return;
    }
    this.scenes.splice(this.currentSceneIdx, 1);
    this.currentSceneIdx = Math.max(0, Math.min(this.currentSceneIdx, this.scenes.length - 1));
    this.animProgress = this.currentSceneIdx;
    this.saveToLocal();
    this._syncUI();
    this.render();
  }

  selectScene(index) {
    this.currentSceneIdx = Math.max(0, Math.min(index, this.scenes.length - 1));
    this.animProgress = this.currentSceneIdx;
    this._syncUI();
    this.render();
  }

  startPlayback() {
    if (this.scenes.length < 2) {
      this.showToast("アニメーション再生するには「＋ 次の動きを追加」で2つ以上のシーンを作成してください");
      return;
    }
    // 末尾にいる場合は先頭から再生
    if (this.animProgress >= this.scenes.length - 1 - 0.01) {
      this.animProgress = 0;
    }
    this.isPlaying = true;
    document.getElementById("btn-play-board").textContent = "⏸ 一時停止";
    this.lastRafTime = performance.now();

    const tick = (now) => {
      if (!this.isPlaying) return;
      const dt = (now - this.lastRafTime) / 1000;
      this.lastRafTime = now;

      // 1シーンあたり標準 1.25秒 で遷移
      const scenePerSec = (1.0 / 1.25) * this.playSpeed;
      this.animProgress += dt * scenePerSec;

      if (this.animProgress >= this.scenes.length - 1) {
        this.animProgress = this.scenes.length - 1;
        this.currentSceneIdx = this.scenes.length - 1;
        this._syncSliderDuringPlay();
        this.render(true);
        this.stopPlayback();
        return;
      }

      this.currentSceneIdx = Math.floor(this.animProgress);
      this._syncSliderDuringPlay();
      this.render(true);
      this.rafId = requestAnimationFrame(tick);
    };

    this.rafId = requestAnimationFrame(tick);
  }

  stopPlayback() {
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.isPlaying) {
      this.isPlaying = false;
      document.getElementById("btn-play-board").textContent = "▶ 再生";
      this.currentSceneIdx = Math.round(this.animProgress);
      this.animProgress = this.currentSceneIdx;
      this._syncUI();
      this.render();
    }
  }

  _syncSliderDuringPlay() {
    const slider = document.getElementById("board-timeline-slider");
    slider.value = this.animProgress.toFixed(2);
    const dispIdx = Math.min(this.scenes.length, Math.floor(this.animProgress) + 1);
    document.getElementById("board-scene-indicator").textContent = `再生中: シーン ${dispIdx} / ${this.scenes.length}`;

    const activeScene = this.scenes[Math.round(this.animProgress)];
    this._updateNoteOverlay(activeScene ? activeScene.note : "");
  }

  _updateSceneHeaderOnly() {
    const dispIdx = Math.round(this.animProgress) + 1;
    document.getElementById("board-scene-indicator").textContent = `シーン ${dispIdx} / ${this.scenes.length}`;
    document.querySelectorAll("#scenes-list .scene-chip").forEach((chip, i) => {
      chip.classList.toggle("active", i === this.currentSceneIdx);
    });
    const cur = this.scenes[this.currentSceneIdx];
    if (cur) {
      document.getElementById("input-scene-note").value = cur.note || "";
      this._updateNoteOverlay(cur.note);
    }
  }

  _syncUI() {
    const slider = document.getElementById("board-timeline-slider");
    slider.max = Math.max(0, this.scenes.length - 1);
    slider.value = this.currentSceneIdx;

    document.getElementById("board-scene-indicator").textContent = `シーン ${this.currentSceneIdx + 1} / ${this.scenes.length}`;

    // シーンチップ一覧再構築
    const listEl = document.getElementById("scenes-list");
    listEl.innerHTML = "";
    this.scenes.forEach((_, idx) => {
      const btn = document.createElement("button");
      btn.className = `scene-chip${idx === this.currentSceneIdx ? " active" : ""}`;
      btn.textContent = `シーン ${idx + 1}`;
      btn.addEventListener("click", () => {
        this.stopPlayback();
        this.selectScene(idx);
      });
      listEl.appendChild(btn);
    });

    const cur = this.scenes[this.currentSceneIdx];
    document.getElementById("input-scene-note").value = cur ? cur.note || "" : "";
    this._updateNoteOverlay(cur ? cur.note : "");
    this._updateTokenEditorUI();
  }

  _updateNoteOverlay(noteText) {
    const el = document.getElementById("board-note-overlay");
    if (noteText && noteText.trim().length > 0) {
      el.textContent = `💬 ${noteText.trim()}`;
      el.classList.remove("hidden");
    } else {
      el.classList.add("hidden");
    }
  }

  _updateTokenEditorUI() {
    const hintBox = document.getElementById("selected-token-editor");
    const controls = document.getElementById("token-edit-controls");
    if (!this.selectedTokenId || this.selectedTokenId === "BALL") {
      hintBox.innerHTML = `<p class="muted-hint">盤面の選手をタップすると背番号や名前（例: タカ）を変更できます</p>`;
      controls.classList.add("hidden");
      return;
    }

    const player = this.roster.find((p) => p.id === this.selectedTokenId);
    if (!player) {
      this.selectedTokenId = null;
      controls.classList.add("hidden");
      return;
    }

    const teamName = player.team === "A" ? "赤チーム" : "青チーム";
    hintBox.innerHTML = `<p style="font-size:0.84rem;font-weight:700;">選択中: ${teamName} [${player.label}]</p>`;
    document.getElementById("input-token-label").value = player.label;
    controls.classList.remove("hidden");
  }

  _getCanvasPoint(e) {
    const r = this.canvas.getBoundingClientRect();
    return {
      x: e.clientX - r.left,
      y: e.clientY - r.top,
    };
  }

  _getTokenRadius(cssWidth) {
    return Math.max(11, Math.min(21, Math.round(cssWidth * 0.029)));
  }

  _onPointerDown(e) {
    if (this.isPlaying) {
      this.stopPlayback();
    }
    if (!this._lastLayout) return;

    const pt = this._getCanvasPoint(e);
    const { rect, cssWidth } = this._lastLayout;
    const scene = this.scenes[this.currentSceneIdx];
    if (!scene) return;

    this.canvas.setPointerCapture(e.pointerId);

    if (this.activeTool === "move") {
      const tokenR = this._getTokenRadius(cssWidth);
      // スマホ指操作向けにヒット半径を少し広めにとる
      const hitRadius = tokenR * 1.45;

      // まずボールの当たり判定
      const ballPos = normToCanvas(scene.ball.x, scene.ball.y, rect);
      if (Math.hypot(pt.x - ballPos.x, pt.y - ballPos.y) <= hitRadius) {
        this.selectedTokenId = "BALL";
        this.draggingTokenId = "BALL";
        this._updateTokenEditorUI();
        this.render();
        return;
      }

      // 選手の当たり判定（後から描かれた手前の選手優先）
      for (let i = this.roster.length - 1; i >= 0; i--) {
        const p = this.roster[i];
        const posNorm = scene.positions[p.id];
        if (!posNorm) continue;
        const cPos = normToCanvas(posNorm.x, posNorm.y, rect);
        if (Math.hypot(pt.x - cPos.x, pt.y - cPos.y) <= hitRadius) {
          this.selectedTokenId = p.id;
          this.draggingTokenId = p.id;
          this._updateTokenEditorUI();
          this.render();
          return;
        }
      }

      // 何もない場所をタップした場合は選択解除
      this.selectedTokenId = null;
      this._updateTokenEditorUI();
      this.render();
    } else {
      // 矢印またはフリーハンド描画開始
      const normPt = canvasToNorm(pt.x, pt.y, rect, true);
      this.activeStroke = {
        type: this.activeTool,
        points: [normPt, normPt],
      };
      this.render();
    }
  }

  _onPointerMove(e) {
    if (!this._lastLayout) return;
    const pt = this._getCanvasPoint(e);
    const { rect } = this._lastLayout;
    const scene = this.scenes[this.currentSceneIdx];
    if (!scene) return;

    if (this.draggingTokenId) {
      const normPt = canvasToNorm(pt.x, pt.y, rect, true);
      if (this.draggingTokenId === "BALL") {
        scene.ball = normPt;
      } else if (scene.positions[this.draggingTokenId]) {
        scene.positions[this.draggingTokenId] = normPt;
      }
      this.render();
    } else if (this.activeStroke) {
      const normPt = canvasToNorm(pt.x, pt.y, rect, true);
      if (this.activeStroke.type === "free") {
        this.activeStroke.points.push(normPt);
      } else {
        this.activeStroke.points[1] = normPt;
      }
      this.render();
    }
  }

  _onPointerUp(e) {
    if (this.draggingTokenId) {
      this.draggingTokenId = null;
      this.saveToLocal();
    }
    if (this.activeStroke) {
      const pts = this.activeStroke.points;
      if (pts.length >= 2) {
        const dx = pts[pts.length - 1].x - pts[0].x;
        const dy = pts[pts.length - 1].y - pts[0].y;
        if (Math.hypot(dx, dy) > 0.015 || pts.length > 4) {
          this.scenes[this.currentSceneIdx].drawings.push(this.activeStroke);
          this.saveToLocal();
        }
      }
      this.activeStroke = null;
      this.render();
    }
    try {
      this.canvas.releasePointerCapture(e.pointerId);
    } catch (_) {}
  }

  /**
   * 滑らかなイージング関数（Smoothstep）
   */
  _easeInOut(t) {
    return t * t * (3 - 2 * t);
  }

  /**
   * 作戦ボード全体を描画する
   * @param {boolean} useInterpolated trueの場合は animProgress に基づきシーン間を補間描画
   */
  render(useInterpolated = false) {
    if (!this.canvas || this.canvas.offsetParent === null) return;

    const layout = setupResponsivePitchCanvas(this.canvas, this.pitchType);
    this._lastLayout = layout;
    const { ctx, cssWidth, cssHeight, rect } = layout;

    drawPitchBackground(ctx, cssWidth, cssHeight, rect, this.pitchType);

    if (this.scenes.length === 0) return;

    const tokenR = this._getTokenRadius(cssWidth);
    const ballR = Math.max(10, Math.round(tokenR * 0.72));

    if (useInterpolated || this.isPlaying) {
      // シーン間補間アニメーション描画
      const baseIdx = Math.min(this.scenes.length - 1, Math.floor(this.animProgress));
      const nextIdx = Math.min(this.scenes.length - 1, baseIdx + 1);
      const rawT = this.animProgress - baseIdx;
      const t = this._easeInOut(rawT);

      const scA = this.scenes[baseIdx];
      const scB = this.scenes[nextIdx];

      // 現在の基準シーンの描画線を表示
      scA.drawings.forEach((d) => drawTacticalStroke(ctx, d, rect));

      // 選手の補間位置を描画
      this.roster.forEach((p) => {
        const posA = scA.positions[p.id];
        const posB = scB.positions[p.id] || posA;
        if (!posA) return;
        const ix = posA.x + (posB.x - posA.x) * t;
        const iy = posA.y + (posB.y - posA.y) * t;
        const cPos = normToCanvas(ix, iy, rect);
        drawPlayerToken(ctx, cPos.x, cPos.y, tokenR, p.team, p.label, false, 1.0, p.colorKey || null);
      });

      // ボールの補間位置を描画
      const bx = scA.ball.x + (scB.ball.x - scA.ball.x) * t;
      const by = scA.ball.y + (scB.ball.y - scA.ball.y) * t;
      const bCanvas = normToCanvas(bx, by, rect);
      drawBallToken(ctx, bCanvas.x, bCanvas.y, ballR, false);
      return;
    }

    // 編集モード時の描画
    const curScene = this.scenes[this.currentSceneIdx];
    const prevScene = this.currentSceneIdx > 0 ? this.scenes[this.currentSceneIdx - 1] : null;

    // 前シーンからの移動ゴースト＆移動軌跡ガイドを描画
    if (this.showGhost && prevScene) {
      ctx.save();
      this.roster.forEach((p) => {
        const prevPos = prevScene.positions[p.id];
        const curPos = curScene.positions[p.id];
        if (!prevPos || !curPos) return;
        const dist = Math.hypot(curPos.x - prevPos.x, curPos.y - prevPos.y);
        if (dist > 0.012) {
          const p1 = normToCanvas(prevPos.x, prevPos.y, rect);
          const p2 = normToCanvas(curPos.x, curPos.y, rect);

          // 薄いゴーストトークン
          drawPlayerToken(ctx, p1.x, p1.y, tokenR * 0.82, p.team, p.label, false, 0.28, p.colorKey || null);

          // 移動ガイド点線
          const theme = resolveTeamTheme(p.team, p.colorKey || null);
          ctx.strokeStyle = theme.stroke;
          ctx.fillStyle = ctx.strokeStyle;
          ctx.lineWidth = 2;
          ctx.setLineDash([5, 4]);
          ctx.beginPath();
          ctx.moveTo(p1.x, p1.y);
          ctx.lineTo(p2.x, p2.y);
          ctx.stroke();
          ctx.setLineDash([]);
          drawArrowHead(ctx, p1.x, p1.y, p2.x, p2.y, 8);
        }
      });

      // ボールの移動ガイド
      const bDist = Math.hypot(curScene.ball.x - prevScene.ball.x, curScene.ball.y - prevScene.ball.y);
      if (bDist > 0.012) {
        const bp1 = normToCanvas(prevScene.ball.x, prevScene.ball.y, rect);
        const bp2 = normToCanvas(curScene.ball.x, curScene.ball.y, rect);
        ctx.strokeStyle = "rgba(253, 224, 71, 0.55)";
        ctx.fillStyle = "rgba(253, 224, 71, 0.55)";
        ctx.lineWidth = 2;
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(bp1.x, bp1.y);
        ctx.lineTo(bp2.x, bp2.y);
        ctx.stroke();
        ctx.setLineDash([]);
      }
      ctx.restore();
    }

    // 書き込み済みの矢印・フリーハンド線を描画
    curScene.drawings.forEach((d) => drawTacticalStroke(ctx, d, rect));
    if (this.activeStroke) {
      drawTacticalStroke(ctx, this.activeStroke, rect);
    }

    // 選手トークンを描画
    this.roster.forEach((p) => {
      const pos = curScene.positions[p.id];
      if (!pos) return;
      const cPos = normToCanvas(pos.x, pos.y, rect);
      const isSel = this.selectedTokenId === p.id;
      drawPlayerToken(ctx, cPos.x, cPos.y, tokenR, p.team, p.label, isSel, 1.0, p.colorKey || null);
    });

    // ボールを描画
    const bPos = normToCanvas(curScene.ball.x, curScene.ball.y, rect);
    drawBallToken(ctx, bPos.x, bPos.y, ballR, this.selectedTokenId === "BALL");
  }

  exportJSON() {
    const payload = {
      app: "SoccerTacticalAI",
      version: 1,
      exportedAt: new Date().toISOString(),
      pitchType: this.pitchType,
      roster: this.roster,
      scenes: this.scenes,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `soccer_board_${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    this.showToast("作戦ボードデータを保存しました");
  }

  importJSON(event) {
    const file = event.target.files && event.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(reader.result);
        if (!Array.isArray(parsed.roster) || !Array.isArray(parsed.scenes) || parsed.scenes.length === 0) {
          throw new Error("不正なファイル形式です");
        }
        this.stopPlayback();
        this.pitchType = parsed.pitchType || "futsal";
        document.getElementById("select-pitch-type").value = this.pitchType;
        this.roster = parsed.roster;
        this.scenes = parsed.scenes;
        this.currentSceneIdx = 0;
        this.animProgress = 0;
        this.saveToLocal();
        this._syncUI();
        this.render();
        this.showToast("作戦ボードデータを読み込みました");
      } catch (err) {
        this.showToast(`読み込みエラー: ${err.message}`, true);
      } finally {
        event.target.value = "";
      }
    };
    reader.readAsText(file);
  }
}
