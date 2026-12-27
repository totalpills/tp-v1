/**
 * Lightweight pre-capture viewfinder analyzer & stillness auto-shutter tracker.
 * Pure typed-array math (no DOM dependency) so it runs smoothly at ~6 Hz on
 * mobile devices and can be unit-tested in Node.
 */

export function analyzeLiveFrame(rgba, width, height, prevGray = null) {
  if (!rgba || width < 4 || height < 4) {
    return {
      meanLuma: 128,
      laplacianVariance: 0,
      glareRatio: 0,
      motionDelta: null,
      dark: false,
      glare: false,
      blurry: false,
      moving: false,
      ready: false,
      tone: 'warn',
      label: 'Starting viewfinder…',
      gray: new Float32Array(0)
    };
  }

  const total = width * height;
  const gray = new Float32Array(total);
  const cx1 = Math.floor(width * 0.15);
  const cx2 = Math.ceil(width * 0.85);
  const cy1 = Math.floor(height * 0.15);
  const cy2 = Math.ceil(height * 0.85);

  let sum = 0;
  let glarePixels = 0;
  let centerPixels = 0;
  let motionSum = 0;
  const hasPrev = prevGray && prevGray.length === total;

  for (let y = 0; y < height; y++) {
    const inY = y >= cy1 && y < cy2;
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const i = row + x;
      const p = i * 4;
      const luma = 0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2];
      gray[i] = luma;
      sum += luma;
      if (inY && x >= cx1 && x < cx2) {
        centerPixels += 1;
        if (luma > 242) glarePixels += 1;
      }
      if (hasPrev) {
        motionSum += Math.abs(luma - prevGray[i]);
      }
    }
  }

  const meanLuma = sum / total;
  const glareRatio = centerPixels > 0 ? glarePixels / centerPixels : 0;
  const motionDelta = hasPrev ? motionSum / total : null;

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

  const dark = meanLuma < 48;
  const glare = glareRatio > 0.085 || meanLuma > 216;
  const blurry = laplacianVariance < 36;
  const moving = motionDelta !== null && motionDelta > 4.0;
  const ready = !dark && !glare && !blurry && !moving;

  let tone = 'ok';
  let label = 'Sharp & ready';
  if (moving) {
    tone = 'warn';
    label = 'Hold steady…';
  } else if (dark) {
    tone = 'warn';
    label = 'Low light – add light';
  } else if (glare) {
    tone = 'warn';
    label = 'Glare – tilt slightly';
  } else if (blurry) {
    tone = 'warn';
    label = 'Focusing – hold steady';
  }

  return {
    meanLuma: Number(meanLuma.toFixed(1)),
    laplacianVariance: Number(laplacianVariance.toFixed(1)),
    glareRatio: Number(glareRatio.toFixed(4)),
    motionDelta: motionDelta === null ? null : Number(motionDelta.toFixed(2)),
    dark,
    glare,
    blurry,
    moving,
    ready,
    tone,
    label,
    gray
  };
}

export function createStillnessTracker({
  requiredMs = 520,
  maxMotion = 3.8,
  minSharpness = 38
} = {}) {
  let stableSince = null;
  let latched = false;

  return {
    update(metrics, nowMs = Date.now()) {
      if (latched) return { progress: 1, triggered: false };
      if (
        !metrics ||
        metrics.dark ||
        metrics.glare ||
        metrics.laplacianVariance < minSharpness ||
        metrics.motionDelta === null ||
        metrics.motionDelta > maxMotion
      ) {
        stableSince = null;
        return { progress: 0, triggered: false };
      }
      if (stableSince === null) {
        stableSince = nowMs;
        return { progress: 0, triggered: false };
      }
      const elapsed = Math.max(0, nowMs - stableSince);
      const progress = Math.min(1, elapsed / requiredMs);
      if (progress >= 1) {
        latched = true;
        return { progress: 1, triggered: true };
      }
      return { progress, triggered: false };
    },
    reset() {
      stableSince = null;
      latched = false;
    }
  };
}
