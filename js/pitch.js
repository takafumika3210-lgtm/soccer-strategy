/**
 * pitch.js
 * サッカー・フットサル2D作戦ボードの共通Canvas描画ユーティリティ
 */

export const PITCH_ASPECT = {
  futsal: 1.72, // フットサル・5対5ミニコート（横長で見やすい比率）
  half: 1.42,   // ハーフコート局面用
  full: 1.56,   // 11人制フルコート
};

/**
 * Canvasの高DPI（Retina・スマホ画面）リサイズを行い、ピッチ内の有効描画領域(rect)を返す
 * ※ canvas.width (DPR倍) が親要素の intrinsic width を押し広げる無限膨張バグを防ぐため、
 *    親ラッパー幅・ビューポート幅・ビューポート高さのすべてに収まるよう style.width/height を明示固定する
 */
export function setupResponsivePitchCanvas(canvas, pitchType = "futsal") {
  const wrapper = canvas.parentElement;
  // 一旦 canvas 自体の幅影響を排除して親コンテナの純粋な利用可能幅を計測
  const viewportMaxW = Math.max(260, (window.innerWidth || 375) - 32);
  let availWidth = wrapper ? wrapper.clientWidth : viewportMaxW;
  if (!availWidth || availWidth > viewportMaxW) {
    availWidth = viewportMaxW;
  }

  const aspect = PITCH_ASPECT[pitchType] || 1.65;
  let cssWidth = Math.max(240, availWidth);
  let cssHeight = Math.round(cssWidth / aspect);

  // スマホ横持ちや小さい画面で縦方向が画面からはみ出さないよう、画面高さの62%以内にアスペクト比維持で縮小フィット
  const viewportMaxH = Math.max(180, Math.round((window.innerHeight || 667) * 0.62));
  if (cssHeight > viewportMaxH) {
    cssHeight = viewportMaxH;
    cssWidth = Math.round(cssHeight * aspect);
  }

  const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
  const targetPixelW = Math.round(cssWidth * dpr);
  const targetPixelH = Math.round(cssHeight * dpr);

  // CSS上の表示サイズを明示固定（これによりDPR倍の内部ピクセル数がレイアウト幅を押し広げるのを完全に防ぐ）
  canvas.style.width = `${cssWidth}px`;
  canvas.style.height = `${cssHeight}px`;

  if (canvas.width !== targetPixelW || canvas.height !== targetPixelH) {
    canvas.width = targetPixelW;
    canvas.height = targetPixelH;
  }

  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  const padX = Math.max(14, Math.round(cssWidth * 0.042));
  const padY = Math.max(10, Math.round(cssHeight * 0.05));

  return {
    ctx,
    cssWidth,
    cssHeight,
    rect: {
      left: padX,
      top: padY,
      width: cssWidth - padX * 2,
      height: cssHeight - padY * 2,
    },
  };
}

/**
 * 正規化座標 (0..1, 0..1) -> Canvas上のCSSピクセル座標へ変換
 */
export function normToCanvas(nx, ny, rect) {
  return {
    x: rect.left + nx * rect.width,
    y: rect.top + ny * rect.height,
  };
}

/**
 * Canvas上のCSSピクセル座標 -> 正規化座標 (0..1, 0..1) へ変換
 */
export function canvasToNorm(cx, cy, rect, clamp = true) {
  let nx = (cx - rect.left) / rect.width;
  let ny = (cy - rect.top) / rect.height;
  if (clamp) {
    nx = Math.max(-0.03, Math.min(1.03, nx));
    ny = Math.max(-0.03, Math.min(1.03, ny));
  }
  return { x: nx, y: ny };
}

/**
 * サッカー・フットサルコート背景と白線を描画する
 */
export function drawPitchBackground(ctx, cssWidth, cssHeight, rect, pitchType = "futsal") {
  // 外周の濃い芝生ベース
  ctx.fillStyle = "#0e512d";
  ctx.fillRect(0, 0, cssWidth, cssHeight);

  // コート内の芝生ストライプ模様
  const stripeCount = pitchType === "half" ? 6 : 10;
  const stripeW = rect.width / stripeCount;
  for (let i = 0; i < stripeCount; i++) {
    ctx.fillStyle = i % 2 === 0 ? "#156d3d" : "#126136";
    ctx.fillRect(rect.left + i * stripeW, rect.top, stripeW + 0.5, rect.height);
  }

  // 白線の共通スタイル
  ctx.strokeStyle = "rgba(255, 255, 255, 0.86)";
  ctx.fillStyle = "rgba(255, 255, 255, 0.88)";
  ctx.lineWidth = 2;
  ctx.lineJoin = "round";

  const { left, top, width: w, height: h } = rect;
  const midX = left + w * 0.5;
  const midY = top + h * 0.5;

  // 外枠（タッチライン・ゴールライン）
  ctx.strokeRect(left, top, w, h);

  if (pitchType === "futsal") {
    // ハーフウェーライン＆センターサークル
    ctx.beginPath();
    ctx.moveTo(midX, top);
    ctx.lineTo(midX, top + h);
    ctx.stroke();

    const centerR = h * 0.16;
    ctx.beginPath();
    ctx.arc(midX, midY, centerR, 0, Math.PI * 2);
    ctx.stroke();

    drawSpot(ctx, midX, midY, 3);

    // 左右ゴール＆フットサルペナルティエリア（扇形＋直線）
    const goalH = h * 0.19;
    const goalDepth = Math.max(8, left * 0.48);
    ctx.strokeRect(left - goalDepth, midY - goalH / 2, goalDepth, goalH);
    ctx.strokeRect(left + w, midY - goalH / 2, goalDepth, goalH);

    const penR = h * 0.28;
    // 左ペナルティエリア
    ctx.beginPath();
    ctx.arc(left, midY, penR, -Math.PI * 0.5, Math.PI * 0.5);
    ctx.stroke();
    // 右ペナルティエリア
    ctx.beginPath();
    ctx.arc(left + w, midY, penR, Math.PI * 0.5, Math.PI * 1.5);
    ctx.stroke();

    // PKマーク・第2PKマーク
    drawSpot(ctx, left + w * 0.15, midY, 2.5);
    drawSpot(ctx, left + w * 0.25, midY, 2.5);
    drawSpot(ctx, left + w * 0.85, midY, 2.5);
    drawSpot(ctx, left + w * 0.75, midY, 2.5);
  } else if (pitchType === "half") {
    // 左側にゴールがあるハーフコート拡大レイアウト（右側がハーフライン）
    const goalH = h * 0.18;
    const goalDepth = Math.max(8, left * 0.5);
    ctx.strokeRect(left - goalDepth, midY - goalH / 2, goalDepth, goalH);

    // ペナルティエリア
    const penW = w * 0.32;
    const penH = h * 0.62;
    ctx.strokeRect(left, midY - penH / 2, penW, penH);

    // ゴールエリア
    const gaW = w * 0.11;
    const gaH = h * 0.30;
    ctx.strokeRect(left, midY - gaH / 2, gaW, gaH);

    // PKスポット＆ペナルティアーク
    const pkX = left + w * 0.215;
    drawSpot(ctx, pkX, midY, 3);
    ctx.beginPath();
    ctx.arc(pkX, midY, h * 0.15, -0.64, 0.64);
    ctx.stroke();

    // 右端（ハーフライン側）のセンターサークル半円
    ctx.beginPath();
    ctx.arc(left + w, midY, h * 0.18, Math.PI * 0.5, Math.PI * 1.5);
    ctx.stroke();
  } else {
    // 11人制フルコート
    ctx.beginPath();
    ctx.moveTo(midX, top);
    ctx.lineTo(midX, top + h);
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(midX, midY, h * 0.145, 0, Math.PI * 2);
    ctx.stroke();
    drawSpot(ctx, midX, midY, 3);

    const goalH = h * 0.14;
    const goalDepth = Math.max(7, left * 0.45);
    ctx.strokeRect(left - goalDepth, midY - goalH / 2, goalDepth, goalH);
    ctx.strokeRect(left + w, midY - goalH / 2, goalDepth, goalH);

    const penW = w * 0.16;
    const penH = h * 0.58;
    ctx.strokeRect(left, midY - penH / 2, penW, penH);
    ctx.strokeRect(left + w - penW, midY - penH / 2, penW, penH);

    const gaW = w * 0.055;
    const gaH = h * 0.27;
    ctx.strokeRect(left, midY - gaH / 2, gaW, gaH);
    ctx.strokeRect(left + w - gaW, midY - gaH / 2, gaW, gaH);

    const pkOffset = w * 0.11;
    drawSpot(ctx, left + pkOffset, midY, 2.5);
    drawSpot(ctx, left + w - pkOffset, midY, 2.5);

    // ペナルティアーク
    ctx.beginPath();
    ctx.arc(left + pkOffset, midY, h * 0.14, -0.65, 0.65);
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(left + w - pkOffset, midY, h * 0.14, Math.PI - 0.65, Math.PI + 0.65);
    ctx.stroke();
  }
}

function drawSpot(ctx, x, y, r = 3) {
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fill();
}

export const BIB_COLOR_THEMES = {
  red:    { light: "#f87171", dark: "#dc2626", text: "#ffffff", border: "#ffffff", stroke: "rgba(248, 113, 113, 0.65)", name: "赤" },
  blue:   { light: "#60a5fa", dark: "#2563eb", text: "#ffffff", border: "#ffffff", stroke: "rgba(96, 165, 250, 0.65)", name: "青" },
  yellow: { light: "#fef08a", dark: "#eab308", text: "#0f172a", border: "#1e293b", stroke: "rgba(250, 204, 21, 0.75)", name: "黄ビブス" },
  orange: { light: "#fdba74", dark: "#ea580c", text: "#ffffff", border: "#ffffff", stroke: "rgba(251, 146, 60, 0.72)", name: "オレンジ" },
  pink:   { light: "#f472b6", dark: "#db2777", text: "#ffffff", border: "#ffffff", stroke: "rgba(244, 114, 182, 0.72)", name: "ピンク" },
  green:  { light: "#d9f99d", dark: "#65a30d", text: "#0f172a", border: "#0f172a", stroke: "rgba(190, 242, 100, 0.75)", name: "蛍光緑" },
  cyan:   { light: "#67e8f9", dark: "#0891b2", text: "#0f172a", border: "#ffffff", stroke: "rgba(34, 211, 238, 0.72)", name: "水色" },
  white:  { light: "#ffffff", dark: "#cbd5e1", text: "#0f172a", border: "#1e293b", stroke: "rgba(241, 245, 249, 0.75)", name: "白" },
  black:  { light: "#475569", dark: "#0f172a", text: "#ffffff", border: "#e2e8f0", stroke: "rgba(148, 163, 184, 0.65)", name: "黒/濃色" },
};

export function resolveTeamTheme(team, colorKey = null) {
  if (colorKey && BIB_COLOR_THEMES[colorKey]) {
    return BIB_COLOR_THEMES[colorKey];
  }
  return team === "A" ? BIB_COLOR_THEMES.red : BIB_COLOR_THEMES.blue;
}

/**
 * 選手トークン（駒）を描画する（ビブスカラー対応）
 */
export function drawPlayerToken(
  ctx,
  x,
  y,
  radius,
  team,
  label,
  isSelected = false,
  alpha = 1.0,
  colorKey = null
) {
  ctx.save();
  ctx.globalAlpha = alpha;

  const theme = resolveTeamTheme(team, colorKey);

  // 選択中リング
  if (isSelected) {
    ctx.beginPath();
    ctx.arc(x, y, radius + 5, 0, Math.PI * 2);
    ctx.strokeStyle = "#fde047";
    ctx.lineWidth = 3;
    ctx.stroke();
  }

  // ドロップシャドウ
  ctx.shadowColor = "rgba(0, 0, 0, 0.48)";
  ctx.shadowBlur = 6;
  ctx.shadowOffsetY = 2;

  // 本体カラー（ビブス色グラデーション）
  const fillGrad = ctx.createRadialGradient(
    x - radius * 0.3,
    y - radius * 0.3,
    radius * 0.1,
    x,
    y,
    radius
  );
  fillGrad.addColorStop(0, theme.light);
  fillGrad.addColorStop(1, theme.dark);

  ctx.beginPath();
  ctx.arc(x, y, radius, 0, Math.PI * 2);
  ctx.fillStyle = fillGrad;
  ctx.fill();

  // 縁取り（芝生の上でも蛍光緑や黄色ビブスが埋もれないようテーマ別の縁色を使用）
  ctx.shadowColor = "transparent";
  ctx.lineWidth = 2.2;
  ctx.strokeStyle = theme.border;
  ctx.stroke();

  // 背番号・名前テキスト
  if (label) {
    const str = String(label);
    const fontSize = str.length >= 3 ? Math.max(9, radius * 0.66) : Math.max(11, radius * 0.92);
    ctx.font = `700 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
    ctx.fillStyle = theme.text;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(str, x, y + 0.5);
  }

  ctx.restore();
}

/**
 * サッカーボールトークン（一目で分かる白黒サッカーボール⚽マーク）を描画する
 */
export function drawBallToken(ctx, x, y, radius, isSelected = false) {
  const r = Math.max(9, radius);
  ctx.save();

  if (isSelected) {
    ctx.beginPath();
    ctx.arc(x, y, r + 4.5, 0, Math.PI * 2);
    ctx.strokeStyle = "#fde047";
    ctx.lineWidth = 2.8;
    ctx.stroke();
  }

  // 芝生の上で浮き立つドロップシャドウ
  ctx.shadowColor = "rgba(0, 0, 0, 0.65)";
  ctx.shadowBlur = 6;
  ctx.shadowOffsetY = 2;

  // 球体ベースの白グラデーション
  const ballGrad = ctx.createRadialGradient(
    x - r * 0.28,
    y - r * 0.28,
    r * 0.08,
    x,
    y,
    r
  );
  ballGrad.addColorStop(0, "#ffffff");
  ballGrad.addColorStop(0.75, "#f1f5f9");
  ballGrad.addColorStop(1, "#cbd5e1");

  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fillStyle = ballGrad;
  ctx.fill();

  // ボール内部のサッカーボール模様（中央五角形＋縫い目＋周囲5パッチ）を円内にクリップ描画
  ctx.shadowColor = "transparent";
  ctx.save();
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.clip();

  const innerR = r * 0.40;
  const seamOuterR = r * 0.78;
  const patchCenterR = r * 0.98;
  const patchR = r * 0.34;

  // 縫い目ライン
  ctx.strokeStyle = "#334155";
  ctx.lineWidth = Math.max(1.0, r * 0.10);
  for (let i = 0; i < 5; i++) {
    const angle = -Math.PI / 2 + (i * Math.PI * 2) / 5;
    ctx.beginPath();
    ctx.moveTo(x + Math.cos(angle) * innerR, y + Math.sin(angle) * innerR);
    ctx.lineTo(x + Math.cos(angle) * seamOuterR, y + Math.sin(angle) * seamOuterR);
    ctx.stroke();
  }

  // 中央の黒い正五角形
  ctx.beginPath();
  for (let i = 0; i < 5; i++) {
    const angle = -Math.PI / 2 + (i * Math.PI * 2) / 5;
    const px = x + Math.cos(angle) * innerR;
    const py = y + Math.sin(angle) * innerR;
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
  ctx.fillStyle = "#0f172a";
  ctx.fill();

  // 外周5箇所の黒いパッチ（一目でサッカーボールに見える決め手）
  for (let i = 0; i < 5; i++) {
    const angle = -Math.PI / 2 + (i * Math.PI * 2) / 5;
    const cx = x + Math.cos(angle) * patchCenterR;
    const cy = y + Math.sin(angle) * patchCenterR;
    ctx.beginPath();
    ctx.arc(cx, cy, patchR, 0, Math.PI * 2);
    ctx.fillStyle = "#0f172a";
    ctx.fill();
  }

  ctx.restore();

  // ボール外周の輪郭線
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.lineWidth = 1.8;
  ctx.strokeStyle = "#0f172a";
  ctx.stroke();

  ctx.restore();
}

/**
 * 矢印やフリーハンド描画オブジェクトを描画する
 * drawing: { type: "pass" | "run" | "free", points: [{x, y}, ...] } (正規化座標)
 */
export function drawTacticalStroke(ctx, drawing, rect) {
  if (!drawing || !drawing.points || drawing.points.length < 2) return;
  ctx.save();

  const pts = drawing.points.map((p) => normToCanvas(p.x, p.y, rect));

  if (drawing.type === "pass") {
    const start = pts[0];
    const end = pts[pts.length - 1];
    ctx.strokeStyle = "#fde047";
    ctx.fillStyle = "#fde047";
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(start.x, start.y);
    ctx.lineTo(end.x, end.y);
    ctx.stroke();
    drawArrowHead(ctx, start.x, start.y, end.x, end.y, 11);
  } else if (drawing.type === "run") {
    const start = pts[0];
    const end = pts[pts.length - 1];
    ctx.strokeStyle = "#f8fafc";
    ctx.fillStyle = "#f8fafc";
    ctx.lineWidth = 2.6;
    ctx.setLineDash([7, 5]);
    ctx.beginPath();
    ctx.moveTo(start.x, start.y);
    ctx.lineTo(end.x, end.y);
    ctx.stroke();
    ctx.setLineDash([]);
    drawArrowHead(ctx, start.x, start.y, end.x, end.y, 10);
  } else if (drawing.type === "free") {
    ctx.strokeStyle = "rgba(251, 191, 36, 0.88)";
    ctx.lineWidth = 3;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.beginPath();
    pts.forEach((pt, idx) => {
      if (idx === 0) ctx.moveTo(pt.x, pt.y);
      else ctx.lineTo(pt.x, pt.y);
    });
    ctx.stroke();
  }

  ctx.restore();
}

export function drawArrowHead(ctx, x1, y1, x2, y2, size = 10) {
  const angle = Math.atan2(y2 - y1, x2 - x1);
  ctx.beginPath();
  ctx.moveTo(x2, y2);
  ctx.lineTo(
    x2 - size * Math.cos(angle - Math.PI / 6),
    y2 - size * Math.sin(angle - Math.PI / 6)
  );
  ctx.lineTo(
    x2 - size * Math.cos(angle + Math.PI / 6),
    y2 - size * Math.sin(angle + Math.PI / 6)
  );
  ctx.closePath();
  ctx.fill();
}
