import type { PlatformId } from '@cp/shared';
import type { Adapter } from './adapters/types';
import { chaoxingAdapter } from './adapters/chaoxing';
import { yuketangAdapter } from './adapters/yuketang';

export const ADAPTERS: Record<PlatformId, Adapter> = {
  chaoxing: chaoxingAdapter,
  yuketang: yuketangAdapter,
};
