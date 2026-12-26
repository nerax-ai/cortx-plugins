import {
  normalizeLoopbackPreviewUrl,
  resolvePreviewNavigation,
  type WorkspaceContentProvenance,
} from '@cortx-ai/sdk';

export interface WorkspacePreviewEndpointOwner {
  assertOwnsLoopbackEndpoint(processId: string, endpoint: ReturnType<typeof normalizeLoopbackPreviewUrl>): Promise<void>;
}

export class WorkspaceBrowserService {
  readonly #owner: WorkspacePreviewEndpointOwner;

  constructor(owner: WorkspacePreviewEndpointOwner) {
    this.#owner = owner;
  }

  async describe(input: string, providerProcessId: string) {
    const endpoint = normalizeLoopbackPreviewUrl(input);
    await this.#owner.assertOwnsLoopbackEndpoint(providerProcessId, endpoint);
    return {
      url: endpoint.url,
      endpoint,
      provenance: { source: 'browser', trust: 'untrusted', url: endpoint.url } satisfies WorkspaceContentProvenance,
    };
  }

  navigate(endpointUrl: string, navigation: string): string {
    return resolvePreviewNavigation(normalizeLoopbackPreviewUrl(endpointUrl), navigation);
  }
}
