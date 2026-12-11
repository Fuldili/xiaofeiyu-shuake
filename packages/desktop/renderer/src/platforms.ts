import type { PlatformId } from '@cp/shared';

export interface UiPlatform {
  id: PlatformId;
  name: string;
  short: string;
  accent: string;
  hint: string;
}

export const UI_PLATFORMS: UiPlatform[] = [
  { id: 'yuketang', name: '雨课堂', short: '雨', accent: '#4c8dff', hint: '心跳上报，速度最快' },
  { id: 'chaoxing', name: '学习通', short: '超', accent: '#2fbf71', hint: '真实播放，按课程限速' },
];

export function uiPlatform(id: PlatformId): UiPlatform {
  return UI_PLATFORMS.find(p => p.id === id) || UI_PLATFORMS[0];
}
