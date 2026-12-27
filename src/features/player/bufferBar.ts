export interface BufferSegment {
  startPercent: number;
  widthPercent: number;
}

export function computeBufferSegment(
  positionSeconds: number,
  cacheDurationSeconds: number,
  durationSeconds: number,
): BufferSegment {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    return { startPercent: 0, widthPercent: 0 };
  }
  const clampedPos = Math.min(durationSeconds, Math.max(0, Number.isFinite(positionSeconds) ? positionSeconds : 0));
  const startPercent = (clampedPos / durationSeconds) * 100;
  if (!Number.isFinite(cacheDurationSeconds) || cacheDurationSeconds <= 0) {
    return { startPercent, widthPercent: 0 };
  }
  const endPos = Math.min(durationSeconds, clampedPos + cacheDurationSeconds);
  const endPercent = (endPos / durationSeconds) * 100;
  return {
    startPercent,
    widthPercent: Math.max(0, endPercent - startPercent),
  };
}
