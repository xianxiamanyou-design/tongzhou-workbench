/** Test-owned coordinator fixture for injected Mock/closed protocol fixtures only.
 * It represents a legacy Mac host so account/version/permission logic can be
 * tested on every OS. It never changes process.platform: real runTests still
 * executes the macOS sandbox on Mac and reports not_run on Windows/Linux.
 * Native admission and friends-mode tests must use Engine's real host defaults.
 */
import { Engine } from '../apps/server/src/engine.js';
import { MockRuntime } from '../apps/worker/src/mock.js';

export const mockHostPlatform = 'darwin' as const;
export type MockDriverFactory = NonNullable<ConstructorParameters<typeof Engine>[1]>;

export function createMockHostEngine(root: string, factory: MockDriverFactory = () => new MockRuntime()): Engine {
  return new Engine(root, factory, true, 'local', mockHostPlatform);
}
