import type { ViralClip } from '../types';

type Segment = Pick<ViralClip, 'start_time' | 'end_time'>;
export const highlightDuration = (segments: Segment[]) => segments.reduce((total, segment) => total + segment.end_time - segment.start_time, 0);
export function highlightPosition(segments: Segment[], index: number, sourceTime: number) {
  const segment = segments[index];
  if (!segment) return 0;
  return highlightDuration(segments.slice(0, index)) + Math.max(0, Math.min(sourceTime - segment.start_time, segment.end_time - segment.start_time));
}
export function highlightSeek(segments: Segment[], time: number) {
  let remaining = Math.max(0, time);
  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index];
    const duration = segment.end_time - segment.start_time;
    if (remaining < duration || index === segments.length - 1) return { index, time: segment.start_time + Math.min(remaining, duration) };
    remaining -= duration;
  }
  return { index: 0, time: 0 };
}
