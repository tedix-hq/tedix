import { expect, it } from "vite-plus/test";
import { gatewayEndpoint } from "./gateway-endpoint";

it("removes only trailing slashes from the customer gateway URL", () => {
	expect(
		gatewayEndpoint({
			type: "openai-compatible",
			baseUrl: "https://models.example/team//v1///",
			keySecretRef: "GATEWAY_KEY",
		}),
	).toEqual({
		baseUrl: "https://models.example/team//v1",
		secretRef: "GATEWAY_KEY",
		headerSecretRefs: {},
	});
});
