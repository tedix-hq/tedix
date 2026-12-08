import { EuResidencyError } from "./catalog";

/**
 * Browser rendering is unavailable on a self-host installation under EU
 * policy: there is no EU-verified renderer to route to. Any use fails with a
 * clear error, and nothing is sent to Cloudflare Browser Rendering.
 */
export function createUnavailableBrowserBinding() {
	const refuse = (): never => {
		throw new EuResidencyError(
			"EU_PROVIDER_ROUTE_REQUIRED",
			"Browser rendering is unavailable on this self-hosted installation: no EU-verified renderer is configured. No request was sent.",
		);
	};
	return {
		fetch: async (): Promise<never> => refuse(),
		launch: async (): Promise<never> => refuse(),
	};
}
