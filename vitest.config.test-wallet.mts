import { mergeConfig } from 'vitest/config';
import base, { TEST_WALLET_LIVE_E2E } from './vitest.config.e2e.mts';

export default { ...mergeConfig(base, {}), test: { environment: 'node', include: [TEST_WALLET_LIVE_E2E] } };
