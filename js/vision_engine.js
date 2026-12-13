/**
 * vision_engine.js (v2.3 高精度＆ビブス色チーム分類強化版)
 * - Google MediaPipe Tasks Vision (ObjectDetector: EfficientDet-Lite2 標準 / Lite0 切替可)
 * - コート4点領域への自動ズームROI ＆ 遠景/近景マルチタイル拡大推論（遠くの選手・小さいボールの検出力向上）
 * - ビブス特化カラー特徴抽出（蛍光色の芝生誤除外防止・脇の下のシャツ色混入防止）＆ ビブス色指定/自動分類
 * - 低閾値ボール候補追跡 ＋ ゼロ位相（遅れなし）軌道スムージング
 */

const MEDIAPIPE_ESM_URL = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/vision_bundle.mjs";
const MEDIAPIPE_WASM_URL = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm";

const MODEL_URLS = {
  lite0: "https://storage.googleapis.com/mediapipe-models/object_detector/efficientdet_lite0/float16/1/efficientdet_lite0.tflite",
  lite2: "https://storage.googleapis.com/mediapipe-models/object_detector/efficientdet_lite2/float16/1/efficientdet_lite2.tflite",
};

/**
 * 4組の対応点 srcPts [[x,y]x4] -> dstPts [[u,v]x4] から 3x3 ホモグラフィ行列 H を算出する
 */
export function computeHomography(srcPts, dstPts) {
  if (!srcPts || !dstPts || srcPts.length !== 4 || dstPts.length !== 4) return null;

  const A = [];
  for (let i = 0; i < 4; i++) {
    const x = srcPts[i][0];
    const y = srcPts[i][1];
    const u = dstPts[i][0];
    const v = dstPts[i][1];

    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y, u]);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y, v]);
  }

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
    if (maxVal < 1e-11) return null;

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
 * 小さいボックスが大きいボックスに包含されている割合（タイル分割境界での二重検出除去用）
 */
function computeContainment(a, b) {
  const ix1 = Math.max(a.x1, b.x1);
  const iy1 = Math.max(a.y1, b.y1);
  const ix2 = Math.min(a.x2, b.x2);
  const iy2 = Math.min(a.y2, b.y2);
  const iw = Math.max(0, ix2 - ix1);
  const ih = Math.max(0, iy2 - iy1);
  const inter = iw * ih;
  if (inter <= 0) return 0;
  const minArea = Math.max(1, Math.min((a.x2 - a.x1) * (a.y2 - a.y1), (b.x2 - b.x1) * (b.y2 - b.y1)));
  return inter / minArea;
}

/**
 * 検出された人物・ボールのボックスまたは足元座標が、ユーザー指定の対象外スペースに入っているか判定する
 * - 足元座標がゾーン内、胴体中心がゾーン内、または面積の28%以上がゾーンに重なっていれば除外(true)とする
 */
export function isDetectionInExclusionZone(boxNorm, footXNorm, footYNorm, exclusionZonesNorm) {
  if (!exclusionZonesNorm || exclusionZonesNorm.length === 0) return false;

  const centerX = (boxNorm.x1 + boxNorm.x2) * 0.5;
  const centerY = (boxNorm.y1 + boxNorm.y2) * 0.5;
  const boxArea = Math.max(1e-6, (boxNorm.x2 - boxNorm.x1) * (boxNorm.y2 - boxNorm.y1));

  for (const z of exclusionZonesNorm) {
    // 1. 足元点がゾーン内
    if (footXNorm >= z.x1 && footXNorm <= z.x2 && footYNorm >= z.y1 && footYNorm <= z.y2) {
      return true;
    }
    // 2. 全身の中心点がゾーン内（奥で立っている子の頭〜胴体を囲んだ場合でも足先のはみ出しに関係なく確実に除外）
    if (centerX >= z.x1 && centerX <= z.x2 && centerY >= z.y1 && centerY <= z.y2) {
      return true;
    }
    // 3. 面積の28%以上が対象外ゾーンと重複
    const ix1 = Math.max(boxNorm.x1, z.x1);
    const iy1 = Math.max(boxNorm.y1, z.y1);
    const ix2 = Math.min(boxNorm.x2, z.x2);
    const iy2 = Math.min(boxNorm.y2, z.y2);
    if (ix2 > ix1 && iy2 > iy1) {
      const interArea = (ix2 - ix1) * (iy2 - iy1);
      if (interArea / boxArea >= 0.28) {
        return true;
      }
    }
  }
  return false;
}

/**
 * 重複検出およびタイル境界での部分重複を統合する Non-Maximum Suppression (NMS)
 */
export function applyNMS(boxes, iouThreshold = 0.45) {
  if (boxes.length <= 1) return boxes;
  const sorted = [...boxes].sort((a, b) => b.score - a.score);
  const kept = [];

  for (const cand of sorted) {
    let overlapped = false;
    for (const k of kept) {
      if (k.category === cand.category) {
        if (computeIoU(k, cand) > iouThreshold || computeContainment(k, cand) > 0.78) {
          overlapped = true;
          break;
        }
      }
    }
    if (!overlapped) kept.push(cand);
  }
  return kept;
}

/**
 * RGB (0..255) から HSV (h: 0..360, s: 0..1, v: 0..1) へ変換
 */
export function rgbToHsv(r, g, b) {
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
 * Canvas上の選手胸元から「ビブス色特徴」を抽出する
 * - 蛍光イエロー・蛍光グリーンビブスが芝生色マスクで消えないよう高明度・高彩度蛍光色を保護
 * - ビブスの脇から見えるインナーTシャツ（黒/白）に引きずられないよう高彩度ピクセルを優先抽出
 */
export function extractBibFeatureFromCtx(ctx, canvasW, canvasH, box) {
  const bw = box.x2 - box.x1;
  const bh = box.y2 - box.y1;
  if (bw < 6 || bh < 12) return null;

  // 胸〜みぞおち中央（ビブスが一番大きく映る 横30%〜70%, 縦21%〜49%）
  const cx1 = Math.max(0, Math.floor(box.x1 + bw * 0.30));
  const cx2 = Math.min(canvasW, Math.ceil(box.x1 + bw * 0.70));
  const cy1 = Math.max(0, Math.floor(box.y1 + bh * 0.21));
  const cy2 = Math.min(canvasH, Math.ceil(box.y1 + bh * 0.49));

  const pw = cx2 - cx1;
  const ph = cy2 - cy1;
  if (pw < 2 || ph < 2) return null;

  const imgData = ctx.getImageData(cx1, cy1, pw, ph).data;
  const validPixels = [];
  const vividPixels = [];
  const fallbackPixels = [];

  const step = Math.max(1, Math.floor((pw * ph) / 80));
  for (let i = 0; i < imgData.length; i += 4 * step) {
    const r = imgData[i];
    const g = imgData[i + 1];
    const b = imgData[i + 2];
    fallbackPixels.push([r, g, b]);

    const hsv = rgbToHsv(r, g, b);

    // 蛍光イエロー〜蛍光ライムビブス (H:48..96, S>=0.45, V>=0.72) は芝生ではなくビブスとして保護
    const isNeonBib = hsv.h >= 48 && hsv.h <= 98 && hsv.s >= 0.45 && hsv.v >= 0.72;
    // 一般的な天然芝・人工芝の緑色を除外
    const isPitchGrass = !isNeonBib && hsv.h >= 72 && hsv.h <= 162 && hsv.s >= 0.20 && hsv.v <= 0.76;
    if (isPitchGrass) continue;

    validPixels.push([r, g, b]);

    // 彩度が高いビブス特有の色ピクセル
    if (hsv.s >= 0.34 && hsv.v >= 0.30) {
      vividPixels.push([r, g, b]);
    }
  }

  const medianRgbOf = (arr) => {
    if (arr.length === 0) return [160, 160, 160];
    const medCh = (ch) => {
      const s = arr.map((p) => p[ch]).sort((a, b) => a - b);
      return s[Math.floor(s.length / 2)];
    };
    return [medCh(0), medCh(1), medCh(2)];
  };

  const baseArr = validPixels.length >= 4 ? validPixels : fallbackPixels;
  const medianRgb = medianRgbOf(baseArr);
  const vividRatio = baseArr.length > 0 ? vividPixels.length / baseArr.length : 0;
  const vividRgb = vividPixels.length >= 3 ? medianRgbOf(vividPixels) : medianRgb;

  return {
    medianRgb,
    vividRgb,
    vividRatio,
  };
}

/**
 * RGB値から最も近いビブス表示テーマカラーキーを判定する
 */
export function rgbToThemeKey(rgb) {
  const { h, s, v } = rgbToHsv(rgb[0], rgb[1], rgb[2]);
  if (s < 0.20) {
    return v >= 0.62 ? "white" : "black";
  }
  if (h >= 340 || h < 14) return "red";
  if (h >= 14 && h < 42) return "orange";
  if (h >= 42 && h < 74) return "yellow";
  if (h >= 74 && h < 158) return "green";
  if (h >= 158 && h < 202) return "cyan";
  if (h >= 202 && h < 268) return "blue";
  return "pink";
}

/**
 * 指定されたビブス色カテゴリにどれだけ一致するかを 0..1 のスコアで返す
 */
export function matchBibCategoryScore(stat, targetBib) {
  // 高彩度成分がある選手は vividRgb を優先評価（インナーシャツ混入対策）
  const useVivid = targetBib !== "white" && stat.vividRatio >= 0.18;
  const rgb = useVivid ? stat.vividRgb : stat.medianRgb;
  const { h, s, v } = rgbToHsv(rgb[0], rgb[1], rgb[2]);

  if (targetBib === "white") {
    if (s <= 0.24 && v >= 0.62) return 0.7 + (v - 0.62) - s * 0.5;
    return 0;
  }

  // 有彩色ビブスは一定以上の彩度・明度が必要
  if (s < 0.28 || v < 0.28 || stat.vividRatio < 0.14) return 0;

  const hueDist = (h1, h2) => {
    const d = Math.abs(h1 - h2) % 360;
    return d > 180 ? 360 - d : d;
  };

  let centerHue = 56;
  let maxTol = 24;
  if (targetBib === "yellow") {
    centerHue = 58; // 黄色〜蛍光イエロー
    maxTol = 25;
  } else if (targetBib === "orange") {
    centerHue = 26;
    maxTol = 18;
  } else if (targetBib === "pink") {
    // 赤〜マゼンタピンク (315..360, 0..16)
    const dRed = Math.min(hueDist(h, 350), hueDist(h, 4));
    const dPink = hueDist(h, 328);
    const d = Math.min(dRed, dPink);
    if (d > 26) return 0;
    return (1 - d / 26) * 0.6 + s * 0.4;
  } else if (targetBib === "green") {
    centerHue = 98; // 蛍光ライム〜緑ビブス
    maxTol = 34;
  } else if (targetBib === "blue") {
    centerHue = 215; // 水色〜青ビブス
    maxTol = 40;
  }

  const dist = hueDist(h, centerHue);
  if (dist > maxTol) return 0;
  return (1 - dist / maxTol) * 0.6 + Math.min(1, s) * 0.25 + Math.min(1, stat.vividRatio) * 0.15;
}

/**
 * 選手群のビブス特徴リスト [{ vividRgb, medianRgb, vividRatio }, ...] から
 * ビブス色モード ("auto" | "yellow" | "orange" | "pink" | "green" | "blue" | "white") に基づいて
 * 2チーム ("A" / "B") およびボード表示カラー (colorKey) を決定する
 */
export function classifyPlayersByBibMode(playerStats, bibMode = "auto") {
  const n = playerStats.length;
  if (n === 0) return { teams: [], colorKeys: [], teamAColor: "red", teamBColor: "blue" };

  const pickContrastTeamBColor = (teamAColor, nonBibStats) => {
    // 非ビブス組の平均的な色を推定しつつ、ビブス色と 확실に見分けがつく色を選ぶ
    if (nonBibStats.length > 0) {
      const avg = [0, 0, 0];
      nonBibStats.forEach((st) => {
        avg[0] += st.medianRgb[0];
        avg[1] += st.medianRgb[1];
        avg[2] += st.medianRgb[2];
      });
      const meanRgb = [avg[0] / nonBibStats.length, avg[1] / nonBibStats.length, avg[2] / nonBibStats.length];
      const naturalKey = rgbToThemeKey(meanRgb);
      if (naturalKey !== teamAColor) {
        return naturalKey;
      }
    }
    return teamAColor === "blue" || teamAColor === "cyan" ? "red" : "blue";
  };

  // 1. ユーザーが明示的にビブス色を指定した場合
  if (bibMode && bibMode !== "auto") {
    const scores = playerStats.map((st) => matchBibCategoryScore(st, bibMode));
    const hasBib = scores.map((sc) => sc >= 0.34);

    // もし閾値0.34で全員同じ側になった場合は上位半分/相対スコアで補助分割
    const bibCount = hasBib.filter(Boolean).length;
    let teams;
    if (bibCount > 0 && bibCount < n) {
      teams = hasBib.map((b) => (b ? "A" : "B"));
    } else {
      const indexed = scores.map((sc, idx) => ({ sc, idx })).sort((a, b) => b.sc - a.sc);
      const split = Math.max(1, Math.round(n / 2));
      teams = new Array(n).fill("B");
      for (let i = 0; i < split; i++) {
        if (indexed[i].sc > 0.10 || bibCount === n) {
          teams[indexed[i].idx] = "A";
        }
      }
    }

    const teamAColor = bibMode === "pink" ? "pink" : bibMode;
    const nonBibStats = playerStats.filter((_, i) => teams[i] === "B");
    const teamBColor = pickContrastTeamBColor(teamAColor, nonBibStats);
    const colorKeys = teams.map((t) => (t === "A" ? teamAColor : teamBColor));
    return { teams, colorKeys, teamAColor, teamBColor };
  }

  // 2. 自動判定モード ("auto"):
  // まず「片方のチームだけが蛍光/有彩色ビブスを着ているケース（黄・オレンジ・ピンク/赤・蛍光緑・青）」を検出
  const candidateBibs = ["yellow", "orange", "pink", "green", "blue"];
  let bestCandidate = null;
  let bestSeparationScore = -1;

  for (const cand of candidateBibs) {
    const scores = playerStats.map((st) => matchBibCategoryScore(st, cand));
    const matched = scores.filter((s) => s >= 0.38);
    const ratio = matched.length / n;
    // 全体の 22%〜78% がそのビブス色を明確に着ている場合、片側ビブス試合と判定！
    if (matched.length >= 1 && matched.length < n && ratio >= 0.22 && ratio <= 0.78) {
      const meanMatch = matched.reduce((a, b) => a + b, 0) / matched.length;
      const balanceBonus = 1.0 - Math.abs(0.5 - ratio); // 5対5など半々に近いほど高評価
      const sepScore = meanMatch * 0.7 + balanceBonus * 0.3;
      if (sepScore > bestSeparationScore) {
        bestSeparationScore = sepScore;
        bestCandidate = { cand, scores };
      }
    }
  }

  if (bestCandidate && n >= 2) {
    const teams = bestCandidate.scores.map((s) => (s >= 0.38 ? "A" : "B"));
    const teamAColor = bestCandidate.cand;
    const nonBibStats = playerStats.filter((_, i) => teams[i] === "B");
    const teamBColor = pickContrastTeamBColor(teamAColor, nonBibStats);
    const colorKeys = teams.map((t) => (t === "A" ? teamAColor : teamBColor));
    return { teams, colorKeys, teamAColor, teamBColor };
  }

  // 3. 両チームともユニフォーム着用（または白vs黒など）の場合は代表RGBで K-Means (k=2) 分類
  const repRgbs = playerStats.map((st) => (st.vividRatio >= 0.25 ? st.vividRgb : st.medianRgb));
  const teams = clusterTeamsKMeans(repRgbs);

  const groupA = repRgbs.filter((_, i) => teams[i] === "A");
  const groupB = repRgbs.filter((_, i) => teams[i] === "B");

  const avgRgb = (arr) => {
    if (arr.length === 0) return [220, 50, 50];
    const s = [0, 0, 0];
    arr.forEach((c) => {
      s[0] += c[0];
      s[1] += c[1];
      s[2] += c[2];
    });
    return [s[0] / arr.length, s[1] / arr.length, s[2] / arr.length];
  };

  let teamAColor = groupA.length > 0 ? rgbToThemeKey(avgRgb(groupA)) : "red";
  let teamBColor = groupB.length > 0 ? rgbToThemeKey(avgRgb(groupB)) : "blue";
  if (teamAColor === teamBColor) {
    teamAColor = "red";
    teamBColor = "blue";
  }

  const colorKeys = teams.map((t) => (t === "A" ? teamAColor : teamBColor));
  return { teams, colorKeys, teamAColor, teamBColor };
}

/**
 * RGB配列群を K-Means (k=2) で2チーム ("A" / "B") に自動クラスタリングする
 */
export function clusterTeamsKMeans(rgbSamples) {
  const n = rgbSamples.length;
  if (n === 0) return [];
  if (n === 1) return ["A"];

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

  for (let iter = 0; iter < 18; iter++) {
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

  const redness0 = c0[0] - c0[2];
  const redness1 = c1[0] - c1[2];
  const teamALabel = redness0 >= redness1 ? 0 : 1;

  return labels.map((l) => (l === teamALabel ? "A" : "B"));
}

function colorDistSq(a, b) {
  const dr = a[0] - b[0];
  const dg = a[1] - b[1];
  const db = a[2] - b[2];
  return dr * dr * 2 + dg * dg * 4 + db * db * 3;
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
   * ボールの弱い検出シグナルも拾えるよう scoreThreshold は 0.14 に設定し、後段でクラス別フィルタをかける
   */
  async ensureDetector(modelKey = "lite2", onStatus = null) {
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

    const modelUrl = MODEL_URLS[modelKey] || MODEL_URLS.lite2;
    if (onStatus) {
      onStatus(
        modelKey === "lite2"
          ? "高精度AIモデル(EfficientDet-Lite2)を準備中..."
          : "高速AIモデル(EfficientDet-Lite0)を準備中..."
      );
    }

    const detectorOpts = (delegate) => ({
      baseOptions: {
        modelAssetPath: modelUrl,
        delegate,
      },
      runningMode: "IMAGE",
      scoreThreshold: 0.14, // 小さいサッカーボールも拾うため低めに受け取り後段で精密選別
      maxResults: 40,
      categoryAllowlist: ["person", "sports ball"],
    });

    try {
      this._detector = await ObjectDetector.createFromOptions(this._visionFileset, detectorOpts("GPU"));
    } catch (_) {
      this._detector = await ObjectDetector.createFromOptions(this._visionFileset, detectorOpts("CPU"));
    }

    this._loadedModelKey = modelKey;
    return this._detector;
  }

  /**
   * 動画を指定区間シークしながらコート集中ズーム推論・ビブス分類・2Dボード射影変換を行う
   */
  async analyzeVideoInBrowser({
    videoFileUrl,
    srcPointsNorm,
    dstPointsNorm,
    exclusionZonesNorm = [],
    startSec,
    endSec,
    sampleFps = 8,
    modelKey = "lite2",
    enableTiledScan = true,
    bibMode = "auto",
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

    const video = createInViewportHiddenVideo();

    try {
      await loadVideoElementSafe(video, videoFileUrl, 60000);

      const vidW = video.videoWidth || 1280;
      const vidH = video.videoHeight || 720;
      const duration = video.duration || endSec;

      const actualStart = Math.max(0, Math.min(startSec, duration));
      const actualEnd = Math.max(actualStart + 0.5, Math.min(endSec, duration));

      // 作業解像度を最大1280pxに引き上げて遠くの選手・ボールのディテールを保持
      const maxDim = 1280;
      const scale = Math.min(1.0, maxDim / Math.max(vidW, vidH));
      const workW = Math.round(vidW * scale);
      const workH = Math.round(vidH * scale);

      const frameCanvas = document.createElement("canvas");
      frameCanvas.width = workW;
      frameCanvas.height = workH;
      const frameCtx = frameCanvas.getContext("2d", { willReadFrequently: true });

      const tileCanvas = document.createElement("canvas");
      const tileCtx = tileCanvas.getContext("2d");

      // 指定されたコート4点から「コート集中ROI（頭上マージン込み）」を計算し無駄な背景・空をカット
      const xs = srcPointsNorm.map((p) => p[0]);
      const ys = srcPointsNorm.map((p) => p[1]);
      const roiX1 = Math.max(0, Math.floor((Math.min(...xs) - 0.06) * workW));
      const roiX2 = Math.min(workW, Math.ceil((Math.max(...xs) + 0.06) * workW));
      const roiY1 = Math.max(0, Math.floor((Math.min(...ys) - 0.18) * workH)); // 奥側の選手の身長分を上に確保
      const roiY2 = Math.min(workH, Math.ceil((Math.max(...ys) + 0.05) * workH));
      const roiW = Math.max(64, roiX2 - roiX1);
      const roiH = Math.max(64, roiY2 - roiY1);

      const dt = 1.0 / Math.max(2, Math.min(15, sampleFps));
      const timestamps = [];
      for (let t = actualStart; t <= actualEnd + 1e-4; t += dt) {
        timestamps.push(Number(Math.min(actualEnd, t).toFixed(3)));
        if (t >= actualEnd) break;
      }

      let nextTrackId = 1;
      const activeTracks = [];
      const tracksRaw = new Map();
      const ballPositions = new Map();
      let prevBallPitch = null; // ボール追跡用の直前ピッチ座標

      for (let stepIdx = 0; stepIdx < timestamps.length; stepIdx++) {
        const tSec = timestamps[stepIdx];
        await seekVideoTo(video, tSec);

        frameCtx.drawImage(video, 0, 0, workW, workH);

        // 1. コート集中ROI全体での推論（画面全体より実質解像度が大幅アップ）
        const rawBoxes = this._cropAndDetect(
          detector,
          frameCanvas,
          tileCanvas,
          tileCtx,
          roiX1,
          roiY1,
          roiW,
          roiH,
          workW,
          workH,
          false
        );

        // 2. 高精度マルチタイル推論（遠景2タイル＋近景2タイルで奥の選手と小さいボールを徹底検出）
        if (enableTiledScan) {
          const subW = Math.round(roiW * 0.58);
          const farH = Math.round(roiH * 0.56);
          const nearH = Math.round(roiH * 0.64);
          const nearY = roiY1 + (roiH - nearH);
          const rightX = roiX1 + (roiW - subW);

          // 左奥ズーム・右奥ズーム
          rawBoxes.push(
            ...this._cropAndDetect(detector, frameCanvas, tileCanvas, tileCtx, roiX1, roiY1, subW, farH, workW, workH, true),
            ...this._cropAndDetect(detector, frameCanvas, tileCanvas, tileCtx, rightX, roiY1, subW, farH, workW, workH, true)
          );
          // 左手前ズーム・右手前ズーム
          rawBoxes.push(
            ...this._cropAndDetect(detector, frameCanvas, tileCanvas, tileCtx, roiX1, nearY, subW, nearH, workW, workH, true),
            ...this._cropAndDetect(detector, frameCanvas, tileCanvas, tileCtx, rightX, nearY, subW, nearH, workW, workH, true)
          );
        }

        const detections = applyNMS(rawBoxes, 0.44);

        const personCandidates = [];
        const ballCandidates = [];

        for (const det of detections) {
          const bw = det.x2 - det.x1;
          const bh = det.y2 - det.y1;
          const boxNorm = {
            x1: det.x1 / workW,
            y1: det.y1 / workH,
            x2: det.x2 / workW,
            y2: det.y2 / workH,
          };

          if (det.category === "sports ball") {
            // 人間サイズのような巨大誤検出や極端に細長いノイズを除外
            const aspect = bw / Math.max(1, bh);
            if (bw > workW * 0.085 || bh > workH * 0.13 || aspect < 0.45 || aspect > 2.2) continue;

            // ボールの中心下寄りを接地点とする
            const bxNorm = ((det.x1 + det.x2) * 0.5) / workW;
            const byNorm = (det.y1 + bh * 0.72) / workH;

            // 対象外スペース内の予備ボール等を除外
            if (isDetectionInExclusionZone(boxNorm, bxNorm, byNorm, exclusionZonesNorm)) {
              continue;
            }

            const mapped = applyHomography(H, bxNorm, byNorm);

            const margin = filterOutside ? 0.05 : 0.65;
            if (
              mapped.x < -margin ||
              mapped.x > 1.0 + margin ||
              mapped.y < -margin ||
              mapped.y > 1.0 + margin
            ) {
              continue;
            }

            ballCandidates.push({
              score: det.score,
              x: Math.max(-0.04, Math.min(1.04, mapped.x)),
              y: Math.max(-0.04, Math.min(1.04, mapped.y)),
              vx: bxNorm,
              vy: byNorm,
            });
          } else if (det.category === "person") {
            // 人物は誤検出防止のためスコア0.26以上かつ極端な横長ノイズを除外
            if (det.score < 0.26) continue;
            if (bw > bh * 1.45) continue;

            // 遠近法による足先バイアスを補正（底辺から身長の3.5%上が実際の両足重心接地点）
            const footXNorm = ((det.x1 + det.x2) * 0.5) / workW;
            const footYNorm = Math.max(0, det.y2 - bh * 0.035) / workH;

            // ユーザー指定の対象外スペース（奥の待機児童・ベンチ等）に入っている人物を確実に除外
            if (isDetectionInExclusionZone(boxNorm, footXNorm, footYNorm, exclusionZonesNorm)) {
              continue;
            }

            const mapped = applyHomography(H, footXNorm, footYNorm);

            // コート外除外がONのときはライン際4%までに厳格化し、奥のライン外に立つ待機列を拾いにくくする
            const margin = filterOutside ? 0.04 : 0.65;
            if (
              mapped.x < -margin ||
              mapped.x > 1.0 + margin ||
              mapped.y < -margin ||
              mapped.y > 1.0 + margin
            ) {
              continue;
            }

            personCandidates.push({
              box: det,
              boxNorm,
              px: Math.max(-0.04, Math.min(1.04, mapped.x)),
              py: Math.max(-0.04, Math.min(1.04, mapped.y)),
              vx: Number(footXNorm.toFixed(4)),
              vy: Number(footYNorm.toFixed(4)),
            });
          }
        }

        // ボール候補の中から信頼度＋直前位置との連続性スコアが最も高いものを採用
        if (ballCandidates.length > 0) {
          let chosenBall = null;
          let bestBallRank = -1e9;
          for (const bc of ballCandidates) {
            let rank = bc.score;
            if (prevBallPitch && stepIdx - prevBallPitch.step <= 5) {
              const dist = Math.hypot(bc.x - prevBallPitch.x, bc.y - prevBallPitch.y);
              // 近くにある連続したボール候補にボーナスを与え、突発的な背景誤検出を抑える
              rank += Math.max(-0.15, 0.22 - dist * 0.6);
            }
            if (rank > bestBallRank) {
              bestBallRank = rank;
              chosenBall = bc;
            }
          }
          if (chosenBall) {
            prevBallPitch = { x: chosenBall.x, y: chosenBall.y, step: stepIdx };
            ballPositions.set(stepIdx, {
              x: Number(chosenBall.x.toFixed(4)),
              y: Number(chosenBall.y.toFixed(4)),
              vx: Number(chosenBall.vx.toFixed(4)),
              vy: Number(chosenBall.vy.toFixed(4)),
            });
          }
        }

        // 既存選手トラックとのマッチング（速度予測 + 2Dピッチ距離 + 画像IoU）
        const maxGapSteps = Math.max(5, Math.round(sampleFps * 1.0));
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
            const maxAllowedDist = 0.15 + 0.045 * Math.min(gap, 5);
            if (pitchDist > maxAllowedDist && iou < 0.14) continue;

            const cost = pitchDist - iou * 0.20;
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
          tr.vxPitch = 0.55 * tr.vxPitch + 0.45 * ((cand.px - tr.px) / gap);
          tr.vyPitch = 0.55 * tr.vyPitch + 0.45 * ((cand.py - tr.py) / gap);
          tr.px = cand.px;
          tr.py = cand.py;
          tr.boxNorm = cand.boxNorm;
          tr.lastStep = stepIdx;

          this._recordTrackObservation(tracksRaw, tr.id, stepIdx, cand, frameCtx, workW, workH);
        }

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
          onProgress(pct, `高精度AIスキャン中... (${stepIdx + 1}/${timestamps.length} フレーム)`);
        }

        await new Promise((r) => setTimeout(r, 0));
      }

      if (onProgress) onProgress(97, "ビブス色のチーム判定と軌道の高精度補正を実行中...");

      const { playersOutput, teamColors } = this._postprocessPlayerTracks(tracksRaw, timestamps.length, bibMode);
      const ballOutput = this._postprocessBallTrack(ballPositions, timestamps.length);

      return {
        video: {
          width: vidW,
          height: vidH,
          start_sec: actualStart,
          end_sec: actualEnd,
          sample_fps: sampleFps,
        },
        bib_mode: bibMode,
        team_colors: teamColors,
        timestamps,
        players: playersOutput,
        ball: ballOutput,
      };
    } finally {
      video.pause();
      video.removeAttribute("src");
      video.load();
      video.remove();
    }
  }

  /**
   * 指定領域をサブCanvasに切り出してObjectDetectorを実行し、全体座標へ戻す
   * isSubTile=true のときはタイルの切断境界で半分に切れた人物ボックス（足元位置が狂う原因）を除外する
   */
  _cropAndDetect(detector, srcCanvas, tileCanvas, tileCtx, cx, cy, cw, ch, fullW, fullH, isSubTile) {
    if (cw < 32 || ch < 32) return [];
    tileCanvas.width = cw;
    tileCanvas.height = ch;
    tileCtx.drawImage(srcCanvas, cx, cy, cw, ch, 0, 0, cw, ch);

    const res = detector.detect(tileCanvas);
    const out = [];
    if (!res || !res.detections) return out;

    for (const d of res.detections) {
      if (!d.boundingBox || !d.categories || d.categories.length === 0) continue;
      const cat = d.categories[0];
      const bb = d.boundingBox;

      // サブタイルの下端で下半身が切れている人物ボックスは足元座標が上にズレるため除外（下側タイル側に任せる）
      if (isSubTile && cat.categoryName === "person") {
        const touchesBottomCut = cy + ch < fullH - 8 && bb.originY + bb.height >= ch - 4;
        if (touchesBottomCut) continue;
      }

      const x1 = Math.max(0, cx + bb.originX);
      const y1 = Math.max(0, cy + bb.originY);
      const x2 = Math.min(fullW, cx + bb.originX + bb.width);
      const y2 = Math.min(fullH, cy + bb.originY + bb.height);
      if (x2 <= x1 + 3 || y2 <= y1 + 4) continue;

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
        bibFeatures: [],
      });
    }
    const entry = tracksRaw.get(trackId);
    entry.frames.set(stepIdx, {
      x: cand.px,
      y: cand.py,
      vx: cand.vx,
      vy: cand.vy,
    });

    if (entry.bibFeatures.length < 24) {
      const feat = extractBibFeatureFromCtx(ctx, workW, workH, cand.box);
      if (feat) entry.bibFeatures.push(feat);
    }
  }

  _postprocessPlayerTracks(tracksRaw, numSteps, bibMode = "auto") {
    const minAppearances = Math.max(2, Math.min(4, Math.floor(numSteps * 0.09)));
    const validIds = [];
    for (const [tid, data] of tracksRaw.entries()) {
      if (data.frames.size >= minAppearances) {
        validIds.push(tid);
      }
    }
    validIds.sort((a, b) => a - b);
    if (validIds.length === 0) {
      return { playersOutput: [], teamColors: { A: "red", B: "blue" } };
    }

    // 各選手トラックの時系列ビブス特徴を集約
    const aggregatedStats = validIds.map((tid) => {
      const feats = tracksRaw.get(tid).bibFeatures;
      if (feats.length === 0) {
        return { medianRgb: [170, 170, 170], vividRgb: [170, 170, 170], vividRatio: 0 };
      }
      const medVec = (key, idx) => {
        const arr = feats.map((f) => f[key][idx]).sort((a, b) => a - b);
        return arr[Math.floor(arr.length / 2)];
      };
      const ratioSorted = feats.map((f) => f.vividRatio).sort((a, b) => a - b);
      const medRatio = ratioSorted[Math.floor(ratioSorted.length / 2)];

      return {
        medianRgb: [medVec("medianRgb", 0), medVec("medianRgb", 1), medVec("medianRgb", 2)],
        vividRgb: [medVec("vividRgb", 0), medVec("vividRgb", 1), medVec("vividRgb", 2)],
        vividRatio: medRatio,
      };
    });

    const { teams, colorKeys, teamAColor, teamBColor } = classifyPlayersByBibMode(aggregatedStats, bibMode);
    const counters = { A: 1, B: 1 };
    const playersOut = [];

    validIds.forEach((tid, idx) => {
      const framesMap = tracksRaw.get(tid).frames;
      const smoothed = smoothTrajectoryZeroPhase(framesMap, numSteps, 7);

      const st = aggregatedStats[idx];
      const dispRgb = st.vividRatio >= 0.20 ? st.vividRgb : st.medianRgb;
      const [r, g, b] = dispRgb.map((v) => Math.max(0, Math.min(255, Math.round(v))));
      const hex = `#${r.toString(16).padStart(2, "0")}${g.toString(16).padStart(2, "0")}${b.toString(16).padStart(2, "0")}`;

      const team = teams[idx];
      const num = counters[team]++;

      playersOut.push({
        id: `p_${tid}`,
        track_id: tid,
        number: num,
        label: String(num),
        team,
        color_key: colorKeys[idx],
        jersey_color: hex,
        bib_stat: st, // 解析後のワンタップビブス色再分類用に保持
        visible: true,
        positions: smoothed,
      });
    });

    return {
      playersOutput: playersOut,
      teamColors: { A: teamAColor, B: teamBColor },
    };
  }

  _postprocessBallTrack(ballMap, numSteps) {
    if (ballMap.size === 0) return new Array(numSteps).fill(null);
    return smoothTrajectoryZeroPhase(ballMap, numSteps, 12);
  }
}

/**
 * 欠損フレーム補間 ＋ スパイク外れ値除去 ＋ ゼロ位相（遅れなし前後対称）スムージング
 */
function smoothTrajectoryZeroPhase(framesMap, numSteps, maxGapFill = 7) {
  const steps = Array.from(framesMap.keys()).sort((a, b) => a - b);
  if (steps.length === 0) return new Array(numSteps).fill(null);

  const dense = new Map(framesMap);
  for (let i = 0; i < steps.length - 1; i++) {
    const s0 = steps[i];
    const s1 = steps[i + 1];
    const gap = s1 - s0;
    if (gap > 1 && gap <= maxGapFill) {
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

  // 連続セグメントごとに3点メディアン外れ値除去＋ゼロ位相ガウシアン平滑化
  const out = new Array(numSteps).fill(null);
  let segStart = -1;

  const flushSegment = (start, end) => {
    const len = end - start + 1;
    const arr = [];
    for (let s = start; s <= end; s++) arr.push({ ...dense.get(s) });

    // 1フレームだけ大きく飛んだ外れ値を3点中央値で抑える
    if (len >= 3) {
      const medFiltered = arr.map((p) => ({ ...p }));
      for (let i = 1; i < len - 1; i++) {
        const mx = [arr[i - 1].x, arr[i].x, arr[i + 1].x].sort((a, b) => a - b)[1];
        const my = [arr[i - 1].y, arr[i].y, arr[i + 1].y].sort((a, b) => a - b)[1];
        if (Math.hypot(arr[i].x - mx, arr[i].y - my) > 0.07) {
          medFiltered[i].x = mx;
          medFiltered[i].y = my;
        }
      }
      for (let i = 0; i < len; i++) arr[i] = medFiltered[i];
    }

    // 前後対称カーネル [0.22, 0.56, 0.22] を2回適用（時間遅れゼロで滑らかに）
    for (let pass = 0; pass < 2; pass++) {
      if (len < 3) break;
      const next = arr.map((p) => ({ ...p }));
      for (let i = 1; i < len - 1; i++) {
        next[i].x = 0.22 * arr[i - 1].x + 0.56 * arr[i].x + 0.22 * arr[i + 1].x;
        next[i].y = 0.22 * arr[i - 1].y + 0.56 * arr[i].y + 0.22 * arr[i + 1].y;
        next[i].vx = 0.22 * arr[i - 1].vx + 0.56 * arr[i].vx + 0.22 * arr[i + 1].vx;
        next[i].vy = 0.22 * arr[i - 1].vy + 0.56 * arr[i].vy + 0.22 * arr[i + 1].vy;
      }
      for (let i = 0; i < len; i++) arr[i] = next[i];
    }

    for (let i = 0; i < len; i++) {
      out[start + i] = {
        x: Number(arr[i].x.toFixed(4)),
        y: Number(arr[i].y.toFixed(4)),
        vx: Number(arr[i].vx.toFixed(4)),
        vy: Number(arr[i].vy.toFixed(4)),
      };
    }
  };

  for (let s = 0; s < numSteps; s++) {
    if (dense.has(s)) {
      if (segStart < 0) segStart = s;
    } else if (segStart >= 0) {
      flushSegment(segStart, s - 1);
      segStart = -1;
    }
  }
  if (segStart >= 0) flushSegment(segStart, numSteps - 1);

  return out;
}

/**
 * モバイルブラウザが「画面外メディア」と判定してデコーダーを止めないようビューポート内右下に2px配置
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

  try {
    video.muted = true;
    const playPromise = video.play();
    if (playPromise && typeof playPromise.then === "function") {
      await Promise.race([playPromise, new Promise((r) => setTimeout(r, 800))]);
    }
    video.pause();
  } catch (_) {}
}

/**
 * 指定秒数のフレームを描画状態までシークするヘルパー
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
      requestAnimationFrame(() => resolve());
    };
    const fallbackTimer = setTimeout(finish, 2500);
    video.addEventListener("seeked", finish, { once: true });
    video.currentTime = target;
  });
}
