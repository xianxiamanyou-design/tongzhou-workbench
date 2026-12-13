import type { ReleaseTarget, RuntimePin } from './manifest.mjs';
export const runtimePins: Readonly<Record<ReleaseTarget, Readonly<RuntimePin>>>;
export const runtimeExecutableHashes: Readonly<Record<ReleaseTarget, string>>;
export const runtimeNpmTreeHashes: Readonly<Record<ReleaseTarget, string>>;
