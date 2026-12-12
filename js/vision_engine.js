/**
 * vision_engine.js
 * サーバー不要・スマホブラウザ内完結の動画AI解析エンジン
 * - Google MediaPipe Tasks Vision (ObjectDetector: EfficientDet-Lite0 / Lite2)
 * - 8自由度ホモグラフィ射影変換ソルバー（部分ピボット付きガウス消去法）
 * - マルチスケールタイル推論 & NMS（遠くの小さい選手の検出力向上）
 * - 速度予測付きマルチオブジェクトトラッキング
 * - ユニフォーム色抽出（芝生マスク除外）＆ K-Means 2チーム自動分類
 */

const MEDIAPIPE_ESM_URL = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/vision_bundle.mjs";
const MEDIAPIPE_WASM_URL = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm";

const MODEL_URLS = {
  lite0: "https://storage.googleapis.com/mediapipe-models/object_detector/efficientdet_lite0/float16/1/efficientdet_lite0.tflite",
  lite2: "https://storage.googleapis.com/mediapipe-models/object_detector/efficientdet_lite2/float16/1/efficientdet_lite2.tflite",
};

/**
 * 4組の対応点 srcPts [[x,y]x4] -> dstPts [[u,v]x4] から 3x3 ホモグラフィ行列 H を算出する
 * @returns {number[] | null} 長さ9の配列 [h00, h01, h02, h10, h11, h12, h20, h21, 1]
 */
export function computeHomography(srcPts, dstPts) {
  if (!srcPts || !dstPts || srcPts.length !== 4 || dstPts.length !== 4) return null;

  // 8x9 拡大係数行列を構築
  const A = [];
  for (let i = 0; i < 4; i++) {
    const x = srcPts[i][0];
    const y = srcPts[i][1];
    const u = dstPts[i][0];
    const v = dstPts[i][1];

    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y, u]);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y, v]);
  }

  // 部分ピボット選択付きガウス・ジョルダン消去法 (8変数)
  const n = 8;
  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let maxVal = Math.abs(A[col][col]);
    for (let row = col + 1; row < n; row++) {
      const val = Math.abs(A[row][col]);
      if (val > maxVal) {
        maxVal = val;
        pivotRow = row;
      }
    }

    if (maxVal < 1e-11) {
      return null; // 4点が一直線上にある等の特異行列
    }

    if (pivotRow !== col) {
      const tmp = A[col];
      A[col] = A[pivotRow];
      A[pivotRow] = tmp;
    }

    const pivot = A[col][col];
    for (let j = col; j <= n; j++) {
      A[col][j] /= pivot;
    }

    for (let row = 0; row < n; row++) {
      if (row === col) continue;
      const factor = A[row][col];
      if (Math.abs(factor) < 1e-15) continue;
      for (let j = col; j <= n; j++) {
        A[row][j] -= factor * A[col][j];
      }
    }
  }

  return [
    A[0][8], A[1][8], A[2][8],
    A[3][8], A[4][8], A[5][8],
    A[6][8], A[7][8], 1.0,
  ];
}

/**
 * 3x3 ホモグラフィ行列 H を使って座標 (x, y) を2Dピッチ座標へ射影変換する
 */
export function applyHomography(H, x, y) {
  const denom = H[6] * x + H[7] * y + H[8];
  if (Math.abs(denom) < 1e-9) return { x: 0.5, y: 0.5 };
  return {
    x: (H[0] * x + H[1] * y + H[2]) / denom,
    y: (H[3] * x + H[4] * y + H[5]) / denom,
  };
}

/**
 * 2つのバウンディングボックス {x1, y1, x2, y2} の IoU を計算する
 */
export function computeIoU(a, b) {
  const ix1 = Math.max(a.x1, b.x1);
  const iy1 = Math.max(a.y1, b.y1);
  const ix2 = Math.min(a.x2, b.x2);
  const iy2 = Math.min(a.y2, b.y2);
  const iw = Math.max(0, ix2 - ix1);
  const ih = Math.max(0, iy2 - iy1);
  const inter = iw * ih;
  if (inter <= 0) return 0;
  const areaA = Math.max(1, (a.x2 - a.x1) * (a.y2 - a.y1));
  const areaB = Math.max(1, (b.x2 - b.x1) * (b.y2 - b.y1));
  return inter / (areaA + areaB - inter);
}

/**
 * 重複検出を統合する Non-Maximum Suppression (NMS)
 */
export function applyNMS(boxes, iouThreshold = 0.48) {
  if (boxes.length <= 1) return boxes;
  const sorted = [...boxes].sort((a, b) => b.score - a.score);
  const kept = [];

  for (const cand of sorted) {
    let overlapped = false;
    for (const k of kept) {
      if (k.category === cand.category && computeIoU(k, cand) > iouThreshold) {
        overlapped = true;
        break;
      }
    }
    if (!overlapped) kept.push(cand);
  }
  return kept;
}

/**
 * RGB (0..255) から HSV (h: 0..360, s: 0..1, v: 0..1) へ変換
 */
function rgbToHsv(r, g, b) {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const d = max - min;
  let h = 0;
  if (d > 1e-5) {
    if (max === rn) h = ((gn - bn) / d) % 6;
    else if (max === gn) h = (bn - rn) / d + 2;
    else h = (rn - gn) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  const s = max === 0 ? 0 : d / max;
  return { h, s, v: max };
}

/**
 * Canvas 2D コンテキスト上の選手バウンディングボックスから芝生色を除外してユニフォーム色 [R, G, B] を抽出
 */
export function extractJerseyColorFromCtx(ctx, canvasW, canvasH, box) {
  const bw = box.x2 - box.x1;
  const bh = box.y2 - box.y1;
  if (bw < 8 || bh < 14) return null;

  const cx1 = Math.max(0, Math.floor(box.x1 + bw * 0.28));
  const cx2 = Math.min(canvasW, Math.ceil(box.x1 + bw * 0.72));
  const cy1 = Math.max(0, Math.floor(box.y1 + bh * 0.18));
  const cy2 = Math.min(canvasH, Math.ceil(box.y1 + bh * 0.48));

  const pw = cx2 - cx1;
  const ph = cy2 - cy1;
  if (pw < 2 || ph < 2) return null;

  const imgData = ctx.getImageData(cx1, cy1, pw, ph).data;
  const rList = [];
  const gList = [];
  const bList = [];

  const allR = [];
  const allG = [];
  const allB = [];

  // ピクセルをサンプリングして芝生の緑を除外
  const step = Math.max(1, Math.floor((pw * ph) / 64));
  for (let i = 0; i < imgData.length; i += 4 * step) {
    const r = imgData[i];
    const g = imgData[i + 1];
    const b = imgData[i + 2];
    allR.push(r);
    allG.push(g);
    allB.push(b);

    const hsv = rgbToHsv(r, g, b);
    const isGrassGreen = hsv.h >= 65 && hsv.h <= 165 && hsv.s >= 0.22;
    if (!isGrassGreen) {
      rList.push(r);
      gList.push(g);
      bList.push(b);
    }
  }

  const pickMedian = (arr) => {
    const s = [...arr].sort((a, b) => a - b);
    return s[Math.floor(s.length / 2)];
  };

  if (rList.length >= 4) {
    return [pickMedian(rList), pickMedian(gList), pickMedian(bList)];
  }
  if (allR.length > 0) {
    return [pickMedian(allR), pickMedian(allG), pickMedian(allB)];
  }
  return null;
}

/**
 * RGB配列群を K-Means (k=2) で2チーム ("A" / "B") に自動クラスタリングする
 */
export function clusterTeamsKMeans(rgbSamples) {
  const n = rgbSamples.length;
  if (n === 0) return [];
  if (n === 1) return ["A"];

  // 最も色が離れている2点を初期セントロイドに選ぶ
  let c0 = [...rgbSamples[0]];
  let maxDist = -1;
  let farthestIdx = 1;
  for (let i = 1; i < n; i++) {
    const d = colorDistSq(c0, rgbSamples[i]);
    if (d > maxDist) {
      maxDist = d;
      farthestIdx = i;
    }
  }
  let c1 = [...rgbSamples[farthestIdx]];

  const labels = new Array(n).fill(0);

  for (let iter = 0; iter < 16; iter++) {
    let changed = false;
    for (let i = 0; i < n; i++) {
      const d0 = colorDistSq(rgbSamples[i], c0);
      const d1 = colorDistSq(rgbSamples[i], c1);
      const newLbl = d0 <= d1 ? 0 : 1;
      if (labels[i] !== newLbl) {
        labels[i] = newLbl;
        changed = true;
      }
    }
    if (!changed && iter > 0) break;

    const sum0 = [0, 0, 0];
    let cnt0 = 0;
    const sum1 = [0, 0, 0];
    let cnt1 = 0;

    for (let i = 0; i < n; i++) {
      if (labels[i] === 0) {
        sum0[0] += rgbSamples[i][0];
        sum0[1] += rgbSamples[i][1];
        sum0[2] += rgbSamples[i][2];
        cnt0++;
      } else {
        sum1[0] += rgbSamples[i][0];
        sum1[1] += rgbSamples[i][1];
        sum1[2] += rgbSamples[i][2];
        cnt1++;
      }
    }
    if (cnt0 > 0) c0 = [sum0[0] / cnt0, sum0[1] / cnt0, sum0[2] / cnt0];
    if (cnt1 > 0) c1 = [sum1[0] / cnt1, sum1[1] / cnt1, sum1[2] / cnt1];
  }

  // 赤みが強い方のクラスタを優先的に Team A（赤駒）へ割り当てると直感的になる
  const redness0 = c0[0] - c0[2];
  const redness1 = c1[0] - c1[2];
  const teamALabel = redness0 >= redness1 ? 0 : 1;

  return labels.map((l) => (l === teamALabel ? "A" : "B"));
}

function colorDistSq(a, b) {
  const dr = a[0] - b[0];
  const dg = a[1] - b[1];
  const db = a[2] - b[2];
  return dr * dr * 2 + dg * dg * 4 + db * db * 3; // 人間の視覚に近い重み付き色距離
}

/**
 * ブラウザ内AI解析＆トラッキング統合クラス
 */
export class BrowserVisionEngine {
  constructor() {
    this._mpModule = null;
    this._visionFileset = null;
    this._detector = null;
    this._loadedModelKey = null;
  }

  /**
   * MediaPipe ObjectDetector をCDNから遅延ロード・初期化する
   * @param {"lite0" | "lite2"} modelKey
   */
  async ensureDetector(modelKey = "lite0", onStatus = null) {
    if (this._detector && this._loadedModelKey === modelKey) {
      return this._detector;
    }

    if (onStatus) onStatus("ブラウザ内AIエンジン(MediaPipe)を読み込み中...");
    if (!this._mpModule) {
      this._mpModule = await import(MEDIAPIPE_ESM_URL);
    }
    const { FilesetResolver, ObjectDetector } = this._mpModule;

    if (!this._visionFileset) {
      this._visionFileset = await FilesetResolver.forVisionTasks(MEDIAPIPE_WASM_URL);
    }

    if (this._detector) {
      try {
        this._detector.close();
      } catch (_) {}
      this._detector = null;
    }

    const modelUrl = MODEL_URLS[modelKey] || MODEL_URLS.lite0;
    if (onStatus) {
      onStatus(
        modelKey === "lite2"
          ? "高精度AIモデル(EfficientDet-Lite2)を準備中..."
          : "軽量AIモデル(EfficientDet-Lite0)を準備中..."
      );
    }

    // まずスマホGPU (WebGL) デリゲートで高速初期化を試み、非対応端末ではCPU (WASM) に自動フォールバック
    try {
      this._detector = await ObjectDetector.createFromOptions(this._visionFileset, {
        baseOptions: {
          modelAssetPath: modelUrl,
          delegate: "GPU",
        },
        runningMode: "IMAGE",
        scoreThreshold: 0.23,
        maxResults: 30,
        categoryAllowlist: ["person", "sports ball"],
      });
    } catch (_) {
      this._detector = await ObjectDetector.createFromOptions(this._visionFileset, {
        baseOptions: {
          modelAssetPath: modelUrl,
          delegate: "CPU",
        },
        runningMode: "IMAGE",
        scoreThreshold: 0.23,
        maxResults: 30,
        categoryAllowlist: ["person", "sports ball"],
      });
    }

    this._loadedModelKey = modelKey;
    return this._detector;
  }

  /**
   * HTMLVideoElement を指定区間シークしながらスマホ内でフレーム解析＆2Dボード座標変換を行う
   */
  async analyzeVideoInBrowser({
    videoFileUrl,
    srcPointsNorm,
    dstPointsNorm,
    startSec,
    endSec,
    sampleFps = 6,
    modelKey = "lite0",
    enableTiledScan = false,
    filterOutside = true,
    onProgress = null,
  }) {
    const H = computeHomography(srcPointsNorm, dstPointsNorm);
    if (!H) {
      throw new Error("コート基準4点から射影変換を計算できませんでした。4点が重なったり一直線になっていないか確認してください。");
    }

    const detector = await this.ensureDetector(modelKey, (msg) => {
      if (onProgress) onProgress(4, msg);
    });

    // 解析専用の動画要素を生成（モバイルブラウザが画面外要素のデコードを止めないようビューポート内に微小配置）
    const video = createInViewportHiddenVideo();

    try {
      await loadVideoElementSafe(video, videoFileUrl, 60000);

      const vidW = video.videoWidth || 1280;
      const vidH = video.videoHeight || 720;
      const duration = video.duration || endSec;

      const actualStart = Math.max(0, Math.min(startSec, duration));
      const actualEnd = Math.max(actualStart + 0.5, Math.min(endSec, duration));

      // 推論用オフスクリーンCanvas（長辺最大960pxに正規化してメモリ・速度を最適化）
      const maxDim = 960;
      const scale = Math.min(1.0, maxDim / Math.max(vidW, vidH));
      const workW = Math.round(vidW * scale);
      const workH = Math.round(vidH * scale);

      const frameCanvas = document.createElement("canvas");
      frameCanvas.width = workW;
      frameCanvas.height = workH;
      const frameCtx = frameCanvas.getContext("2d", { willReadFrequently: true });

      // タイル分割スキャン用のサブCanvas（奥の小さい選手の検出力アップ用）
      const tileCanvas = document.createElement("canvas");
      const tileCtx = tileCanvas.getContext("2d");

      const dt = 1.0 / Math.max(2, Math.min(12, sampleFps));
      const timestamps = [];
      for (let t = actualStart; t <= actualEnd + 1e-4; t += dt) {
        timestamps.push(Number(Math.min(actualEnd, t).toFixed(3)));
        if (t >= actualEnd) break;
      }

      // マルチオブジェクトトラッカー状態
      let nextTrackId = 1;
      const activeTracks = []; // { id, lastStep, px, py, vxPitch, vyPitch, boxNorm }
      const tracksRaw = new Map(); // id -> { frames: Map(stepIdx -> {x,y,vx,vy}), colorsRgb: [] }
      const ballPositions = new Map(); // stepIdx -> {x,y,vx,vy}

      for (let stepIdx = 0; stepIdx < timestamps.length; stepIdx++) {
        const tSec = timestamps[stepIdx];
        await seekVideoTo(video, tSec);

        frameCtx.drawImage(video, 0, 0, workW, workH);

        // 1. 全体フレームでのAI検出
        const rawBoxes = this._detectOnCanvas(detector, frameCanvas, 0, 0, workW, workH);

        // 2. 高精度タイル分割スキャン（ONの場合、左右60%オーバーラップ領域を拡大推論して小さい選手も拾う）
        if (enableTiledScan) {
          const tw = Math.round(workW * 0.6);
          const th = Math.round(workH * 0.78);
          const topOffset = Math.round(workH * 0.08);
          tileCanvas.width = tw;
          tileCanvas.height = th;

          // 左タイル
          tileCtx.drawImage(frameCanvas, 0, topOffset, tw, th, 0, 0, tw, th);
          const leftBoxes = this._detectOnCanvas(detector, tileCanvas, 0, topOffset, workW, workH);
          rawBoxes.push(...leftBoxes);

          // 右タイル
          const rightOffset = workW - tw;
          tileCtx.drawImage(frameCanvas, rightOffset, topOffset, tw, th, 0, 0, tw, th);
          const rightBoxes = this._detectOnCanvas(detector, tileCanvas, rightOffset, topOffset, workW, workH);
          rawBoxes.push(...rightBoxes);
        }

        const detections = applyNMS(rawBoxes, 0.46);

        // 人物とボールに振り分け＆ホモグラフィ射影変換
        const personCandidates = [];
        let bestBall = null;

        for (const det of detections) {
          const footXNorm = ((det.x1 + det.x2) * 0.5) / workW;
          const footYNorm = det.y2 / workH;
          const mapped = applyHomography(H, footXNorm, footYNorm);

          const margin = filterOutside ? 0.14 : 0.65;
          if (
            mapped.x < -margin ||
            mapped.x > 1.0 + margin ||
            mapped.y < -margin ||
            mapped.y > 1.0 + margin
          ) {
            continue;
          }

          const px = Math.max(-0.06, Math.min(1.06, mapped.x));
          const py = Math.max(-0.06, Math.min(1.06, mapped.y));

          if (det.category === "sports ball") {
            if (!bestBall || det.score > bestBall.score) {
              bestBall = { score: det.score, x: px, y: py, vx: footXNorm, vy: footYNorm };
            }
          } else if (det.category === "person") {
            personCandidates.push({
              box: det,
              boxNorm: {
                x1: det.x1 / workW,
                y1: det.y1 / workH,
                x2: det.x2 / workW,
                y2: det.y2 / workH,
              },
              px,
              py,
              vx: Number(footXNorm.toFixed(4)),
              vy: Number(footYNorm.toFixed(4)),
            });
          }
        }

        if (bestBall) {
          ballPositions.set(stepIdx, {
            x: Number(bestBall.x.toFixed(4)),
            y: Number(bestBall.y.toFixed(4)),
            vx: Number(bestBall.vx.toFixed(4)),
            vy: Number(bestBall.vy.toFixed(4)),
          });
        }

        // 既存トラックとのコスト最小マッチング（2Dピッチ予測位置距離 + 画像IoU）
        const maxGapSteps = Math.max(4, Math.round(sampleFps * 0.9));
        for (let i = activeTracks.length - 1; i >= 0; i--) {
          if (stepIdx - activeTracks[i].lastStep > maxGapSteps) {
            activeTracks.splice(i, 1);
          }
        }

        const pairs = [];
        for (let tIdx = 0; tIdx < activeTracks.length; tIdx++) {
          const tr = activeTracks[tIdx];
          const gap = stepIdx - tr.lastStep;
          const predX = tr.px + tr.vxPitch * gap;
          const predY = tr.py + tr.vyPitch * gap;

          for (let cIdx = 0; cIdx < personCandidates.length; cIdx++) {
            const cand = personCandidates[cIdx];
            const pitchDist = Math.hypot(cand.px - predX, cand.py - predY);
            const iou = computeIoU(tr.boxNorm, cand.boxNorm);
            // 1ステップあたりコート幅の22%以上ワープする組み合わせは別人とみなす
            const maxAllowedDist = 0.16 + 0.05 * Math.min(gap, 4);
            if (pitchDist > maxAllowedDist && iou < 0.15) continue;

            const cost = pitchDist - iou * 0.18;
            pairs.push({ tIdx, cIdx, cost });
          }
        }

        pairs.sort((a, b) => a.cost - b.cost);
        const usedTracks = new Set();
        const usedCands = new Set();

        for (const pair of pairs) {
          if (usedTracks.has(pair.tIdx) || usedCands.has(pair.cIdx)) continue;
          usedTracks.add(pair.tIdx);
          usedCands.add(pair.cIdx);

          const tr = activeTracks[pair.tIdx];
          const cand = personCandidates[pair.cIdx];
          const gap = Math.max(1, stepIdx - tr.lastStep);
          tr.vxPitch = 0.5 * tr.vxPitch + 0.5 * ((cand.px - tr.px) / gap);
          tr.vyPitch = 0.5 * tr.vyPitch + 0.5 * ((cand.py - tr.py) / gap);
          tr.px = cand.px;
          tr.py = cand.py;
          tr.boxNorm = cand.boxNorm;
          tr.lastStep = stepIdx;

          this._recordTrackObservation(tracksRaw, tr.id, stepIdx, cand, frameCtx, workW, workH);
        }

        // 未マッチの新規選手トラックを登録
        for (let cIdx = 0; cIdx < personCandidates.length; cIdx++) {
          if (usedCands.has(cIdx)) continue;
          const cand = personCandidates[cIdx];
          const newId = nextTrackId++;
          activeTracks.push({
            id: newId,
            lastStep: stepIdx,
            px: cand.px,
            py: cand.py,
            vxPitch: 0,
            vyPitch: 0,
            boxNorm: cand.boxNorm,
          });
          this._recordTrackObservation(tracksRaw, newId, stepIdx, cand, frameCtx, workW, workH);
        }

        if (onProgress) {
          const pct = Math.min(95, Math.round(((stepIdx + 1) / timestamps.length) * 88) + 6);
          onProgress(pct, `スマホ内AIで動きを解析中... (${stepIdx + 1}/${timestamps.length} フレーム)`);
        }

        // UIスレッドをブロックしないよう1フレーム待機
        await new Promise((r) => setTimeout(r, 0));
      }

      if (onProgress) onProgress(97, "軌道のスムージングとチーム色分けを実行中...");

      const playersOutput = this._postprocessPlayerTracks(tracksRaw, timestamps.length);
      const ballOutput = this._postprocessBallTrack(ballPositions, timestamps.length);

      return {
        video: {
          width: vidW,
          height: vidH,
          start_sec: actualStart,
          end_sec: actualEnd,
          sample_fps: sampleFps,
        },
        timestamps,
        players: playersOutput,
        ball: ballOutput,
      };
    } finally {
      // メモリおよび一時DOM要素を確実に解放
      video.pause();
      video.removeAttribute("src");
      video.load();
      video.remove();
    }
  }

  _detectOnCanvas(detector, canvas, offsetX, offsetY, fullW, fullH) {
    const res = detector.detect(canvas);
    const out = [];
    if (!res || !res.detections) return out;

    for (const d of res.detections) {
      if (!d.boundingBox || !d.categories || d.categories.length === 0) continue;
      const cat = d.categories[0];
      const bb = d.boundingBox;
      const x1 = Math.max(0, offsetX + bb.originX);
      const y1 = Math.max(0, offsetY + bb.originY);
      const x2 = Math.min(fullW, offsetX + bb.originX + bb.width);
      const y2 = Math.min(fullH, offsetY + bb.originY + bb.height);
      if (x2 <= x1 + 4 || y2 <= y1 + 6) continue;

      out.push({
        x1,
        y1,
        x2,
        y2,
        score: cat.score,
        category: cat.categoryName,
      });
    }
    return out;
  }

  _recordTrackObservation(tracksRaw, trackId, stepIdx, cand, ctx, workW, workH) {
    if (!tracksRaw.has(trackId)) {
      tracksRaw.set(trackId, {
        frames: new Map(),
        colorsRgb: [],
      });
    }
    const entry = tracksRaw.get(trackId);
    entry.frames.set(stepIdx, {
      x: cand.px,
      y: cand.py,
      vx: cand.vx,
      vy: cand.vy,
    });

    if (entry.colorsRgb.length < 20) {
      const rgb = extractJerseyColorFromCtx(ctx, workW, workH, cand.box);
      if (rgb) entry.colorsRgb.push(rgb);
    }
  }

  _postprocessPlayerTracks(tracksRaw, numSteps) {
    const minAppearances = Math.max(2, Math.min(4, Math.floor(numSteps * 0.1)));
    const validIds = [];
    for (const [tid, data] of tracksRaw.entries()) {
      if (data.frames.size >= minAppearances) {
        validIds.push(tid);
      }
    }
    validIds.sort((a, b) => a - b);
    if (validIds.length === 0) return [];

    // 各選手の代表ユニフォーム色(RGB)を算出
    const repColors = validIds.map((tid) => {
      const samples = tracksRaw.get(tid).colorsRgb;
      if (samples.length === 0) return [180, 180, 180];
      const med = (idx) => {
        const arr = samples.map((c) => c[idx]).sort((a, b) => a - b);
        return arr[Math.floor(arr.length / 2)];
      };
      return [med(0), med(1), med(2)];
    });

    const teams = clusterTeamsKMeans(repColors);
    const counters = { A: 1, B: 1 };
    const playersOut = [];

    validIds.forEach((tid, idx) => {
      const framesMap = tracksRaw.get(tid).frames;
      const steps = Array.from(framesMap.keys()).sort((a, b) => a - b);
      const first = steps[0];
      const last = steps[steps.length - 1];

      // 短い途切れ（最大6ステップ）を線形補間
      const dense = new Map(framesMap);
      for (let i = 0; i < steps.length - 1; i++) {
        const s0 = steps[i];
        const s1 = steps[i + 1];
        const gap = s1 - s0;
        if (gap > 1 && gap <= 6) {
          const p0 = framesMap.get(s0);
          const p1 = framesMap.get(s1);
          for (let g = 1; g < gap; g++) {
            const r = g / gap;
            dense.set(s0 + g, {
              x: p0.x + (p1.x - p0.x) * r,
              y: p0.y + (p1.y - p0.y) * r,
              vx: p0.vx + (p1.vx - p0.vx) * r,
              vy: p0.vy + (p1.vy - p0.vy) * r,
            });
          }
        }
      }

      // EMA平滑化フィルタ
      const alpha = 0.45;
      let emaX = null;
      let emaY = null;
      const smoothed = new Array(numSteps).fill(null);

      for (let s = first; s <= last; s++) {
        if (dense.has(s)) {
          const pt = dense.get(s);
          if (emaX === null) {
            emaX = pt.x;
            emaY = pt.y;
          } else {
            emaX = alpha * pt.x + (1 - alpha) * emaX;
            emaY = alpha * pt.y + (1 - alpha) * emaY;
          }
          smoothed[s] = {
            x: Number(emaX.toFixed(4)),
            y: Number(emaY.toFixed(4)),
            vx: Number(pt.vx.toFixed(4)),
            vy: Number(pt.vy.toFixed(4)),
          };
        } else {
          emaX = null;
          emaY = null;
        }
      }

      const [r, g, b] = repColors[idx].map((v) => Math.max(0, Math.min(255, Math.round(v))));
      const hex = `#${r.toString(16).padStart(2, "0")}${g.toString(16).padStart(2, "0")}${b.toString(16).padStart(2, "0")}`;
      const team = teams[idx];
      const num = counters[team]++;

      playersOut.push({
        id: `p_${tid}`,
        track_id: tid,
        number: num,
        label: String(num),
        team,
        jersey_color: hex,
        visible: true,
        positions: smoothed,
      });
    });

    return playersOut;
  }

  _postprocessBallTrack(ballMap, numSteps) {
    const out = new Array(numSteps).fill(null);
    if (ballMap.size === 0) return out;

    const steps = Array.from(ballMap.keys()).sort((a, b) => a - b);
    const dense = new Map(ballMap);
    for (let i = 0; i < steps.length - 1; i++) {
      const s0 = steps[i];
      const s1 = steps[i + 1];
      const gap = s1 - s0;
      if (gap > 1 && gap <= 8) {
        const p0 = ballMap.get(s0);
        const p1 = ballMap.get(s1);
        for (let g = 1; g < gap; g++) {
          const r = g / gap;
          dense.set(s0 + g, {
            x: Number((p0.x + (p1.x - p0.x) * r).toFixed(4)),
            y: Number((p0.y + (p1.y - p0.y) * r).toFixed(4)),
            vx: Number((p0.vx + (p1.vx - p0.vx) * r).toFixed(4)),
            vy: Number((p0.vy + (p1.vy - p0.vy) * r).toFixed(4)),
          });
        }
      }
    }
    for (const [s, pt] of dense.entries()) {
      out[s] = pt;
    }
    return out;
  }
}

/**
 * モバイルブラウザ（iOS Safari / Android Chrome）が「画面外メディア」と判定して
 * ハードウェアデコーダーを停止するのを防ぐため、ビューポート内右下に2pxの透明要素として配置する
 */
export function createInViewportHiddenVideo() {
  const video = document.createElement("video");
  video.style.position = "fixed";
  video.style.right = "0";
  video.style.bottom = "0";
  video.style.width = "2px";
  video.style.height = "2px";
  video.style.opacity = "0.01";
  video.style.pointerEvents = "none";
  video.style.zIndex = "-1";
  video.muted = true;
  video.defaultMuted = true;
  video.playsInline = true;
  video.setAttribute("muted", "");
  video.setAttribute("playsinline", "");
  video.setAttribute("webkit-playsinline", "true");
  video.preload = "auto";
  document.body.appendChild(video);
  return video;
}

/**
 * iPhone Safari / Android Chrome で動画メタデータ読み込み＆デコーダー起動を確実に行うヘルパー
 * イベント取りこぼし対策として 150ms ごとの readyState ポーリングも併用する
 */
export async function loadVideoElementSafe(video, srcUrl, timeoutMs = 60000, onTick = null) {
  await new Promise((resolve, reject) => {
    let settled = false;
    const startTime = Date.now();

    const cleanup = () => {
      clearTimeout(timer);
      clearInterval(poller);
      video.removeEventListener("loadedmetadata", onReady);
      video.removeEventListener("loadeddata", onReady);
      video.removeEventListener("canplay", onReady);
      video.removeEventListener("durationchange", onDurationCheck);
      video.removeEventListener("resize", onDurationCheck);
      video.removeEventListener("error", onErr);
    };

    const onReady = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };

    const onDurationCheck = () => {
      if (video.readyState >= 1 || video.videoWidth > 0 || (Number.isFinite(video.duration) && video.duration > 0)) {
        onReady();
      }
    };

    const onErr = () => {
      if (settled) return;
      settled = true;
      cleanup();
      const code = video.error ? video.error.code : 0;
      const reasonMap = {
        1: "読み込みが中断されました",
        2: "データ読み取りエラーが発生しました",
        3: "動画のデコードに失敗しました（特殊なコーデックの可能性があります）",
        4: "このブラウザが対応していない動画形式です（H.264 MP4形式をお試しください）",
      };
      reject(new Error(reasonMap[code] || "動画の読み込みエラーが発生しました"));
    };

    const poller = setInterval(() => {
      if (video.error) {
        onErr();
        return;
      }
      if (video.readyState >= 1 || video.videoWidth > 0 || (Number.isFinite(video.duration) && video.duration > 0)) {
        onReady();
        return;
      }
      if (onTick) {
        const elapsed = ((Date.now() - startTime) / 1000).toFixed(0);
        onTick(elapsed, video.readyState, video.networkState);
      }
    }, 150);

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        new Error(
          `動画の読み込みがタイムアウトしました (state:${video.readyState}/net:${video.networkState})。一旦ページを再読み込みするか、標準カメラの短い動画でお試しください。`
        )
      );
    }, timeoutMs);

    video.addEventListener("loadedmetadata", onReady);
    video.addEventListener("loadeddata", onReady);
    video.addEventListener("canplay", onReady);
    video.addEventListener("durationchange", onDurationCheck);
    video.addEventListener("resize", onDurationCheck);
    video.addEventListener("error", onErr);

    video.src = srcUrl;
    video.load();
  });

  // iOS Safari でデコーダーを起こし、drawImage が黒画面にならないようにする
  try {
    video.muted = true;
    const playPromise = video.play();
    if (playPromise && typeof playPromise.then === "function") {
      await Promise.race([playPromise, new Promise((r) => setTimeout(r, 800))]);
    }
    video.pause();
  } catch (_) {
    // 自動再生が制限された環境でも後続の seekVideoTo でフレーム展開される
  }
}

/**
 * iPhone Safari / Android Chrome で確実に指定秒数のフレームを描画状態までシークするヘルパー
 */
export function seekVideoTo(video, timeSec) {
  return new Promise((resolve) => {
    const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : timeSec;
    const target = Math.max(0, Math.min(dur, timeSec));
    if (Math.abs(video.currentTime - target) < 0.015 && video.readyState >= 2) {
      resolve();
      return;
    }
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(fallbackTimer);
      video.removeEventListener("seeked", finish);
      // iOS Safari で seeked 直後の1フレーム描画を安定させるためわずかに待つ
      requestAnimationFrame(() => resolve());
    };
    const fallbackTimer = setTimeout(finish, 2500);
    video.addEventListener("seeked", finish, { once: true });
    video.currentTime = target;
  });
}
