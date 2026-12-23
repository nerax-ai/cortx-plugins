import type { RestrictedCommandRequest, RestrictedRunner, RestrictedRunnerPolicy, RestrictedRunnerSupport } from './types.js';

/** Fail-closed port for a native restricted-token/AppContainer + Job Object host adapter. */
export class WindowsRestrictedRunner implements RestrictedRunner {
  readonly support: RestrictedRunnerSupport;
  readonly #policy: RestrictedRunnerPolicy;

  constructor(policy: RestrictedRunnerPolicy, support: RestrictedRunnerSupport) {
    this.#policy = policy;
    this.support = support;
  }

  async run(_request: RestrictedCommandRequest) {
    return { success: false, error: `Windows restricted worker is unavailable: ${this.support.reason ?? 'restricted token adapter not activated'}` };
  }

  close(): void {
    void this.#policy;
  }
}
