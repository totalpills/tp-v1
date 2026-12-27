/** Lightweight blur / brightness checks. Operates on RGBA pixel data. */
export function measureQuality(rgba, width, height) {
  if (!rgba || width < 3 || height < 3) {
    return { meanLuma: 128, laplacianVariance: 0, blurry: false, dark: false, bright: false, hints: [] };
  }
  const gray = new Float32Array(width * height);
  let sum = 0;
  for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
    const y = 0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2];
    gray[i] = y;
    sum += y;
  }
  const meanLuma = sum / gray.length;

  let lapSum = 0;
  let lapSq = 0;
  let count = 0;
  for (let y = 1; y < height - 1; y++) {
    const row = y * width;
    for (let x = 1; x < width - 1; x++) {
      const i = row + x;
      const lap = gray[i - 1] + gray[i + 1] + gray[i - width] + gray[i + width] - 4 * gray[i];
      lapSum += lap;
      lapSq += lap * lap;
      count += 1;
    }
  }
  const lapMean = count ? lapSum / count : 0;
  const laplacianVariance = count ? Math.max(0, lapSq / count - lapMean * lapMean) : 0;

  const blurry = laplacianVariance < 38;
  const dark = meanLuma < 48;
  const bright = meanLuma > 214;
  const hints = [];
  if (dark) hints.push('Photo looks dark – more even light may improve detection.');
  if (bright) hints.push('Photo looks overexposed – glare can hide pill edges.');
  if (blurry) hints.push('Photo looks slightly blurry – hold steady and tap to focus if you can.');

  return { meanLuma: Number(meanLuma.toFixed(1)), laplacianVariance: Number(laplacianVariance.toFixed(1)), blurry, dark, bright, hints };
}

/** Quality check on a canvas, downscaled to at most 256px for speed. */
export function measureCanvasQuality(sourceCanvas) {
  try {
    const maxSide = 256;
    const scale = Math.min(1, maxSide / Math.max(sourceCanvas.width, sourceCanvas.height));
    const w = Math.max(3, Math.round(sourceCanvas.width * scale));
    const h = Math.max(3, Math.round(sourceCanvas.height * scale));
    const small = document.createElement('canvas');
    small.width = w;
    small.height = h;
    const ctx = small.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(sourceCanvas, 0, 0, w, h);
    const { data } = ctx.getImageData(0, 0, w, h);
    return measureQuality(data, w, h);
  } catch (_) {
    return { meanLuma: 128, laplacianVariance: 0, blurry: false, dark: false, bright: false, hints: [] };
  }
}
