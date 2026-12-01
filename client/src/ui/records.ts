import type { TrackId } from '@apexline/shared';

const STORAGE_PREFIX = 'apexline_pb_';

export function getTrackRecordMs(trackId: TrackId): number | null {
  try {
    const raw = window.localStorage.getItem(`${STORAGE_PREFIX}${trackId}`);
    if (!raw) return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  } catch {
    return null;
  }
}

export function saveTrackRecordMs(trackId: TrackId, ms: number): boolean {
  if (!Number.isFinite(ms) || ms <= 0) return false;
  const rounded = Math.round(ms);
  try {
    const existing = getTrackRecordMs(trackId);
    if (existing !== null && rounded >= existing) {
      return false;
    }
    window.localStorage.setItem(`${STORAGE_PREFIX}${trackId}`, String(rounded));
    return true;
  } catch {
    return false;
  }
}

export function formatLapTime(ms: number): string {
  const clamped = ms > 0 ? ms : 0;
  const totalTenths = Math.floor(clamped / 100);
  const tenths = totalTenths % 10;
  const totalSec = Math.floor(totalTenths / 10);
  const sec = totalSec % 60;
  const min = Math.floor(totalSec / 60);
  return `${min < 10 ? '0' : ''}${min}:${sec < 10 ? '0' : ''}${sec}.${tenths}`;
}
