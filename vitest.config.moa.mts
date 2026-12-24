import base, { MOA_E2E } from './vitest.config.e2e.mts';

/** The Moa sale on local chains. scripts/moa-local-e2e.sh starts what these tests need. */
export default { ...base, test: { ...base.test, include: MOA_E2E, exclude: ['**/node_modules/**'], fileParallelism: false } };
