import { expect, it } from "vite-plus/test";
import { applyGatewayKey, customerGatewayModel } from "./customer-gateway";

it("refuses a private gateway address", () => {
	expect(() =>
		customerGatewayModel({
			baseUrl: "https://10.0.0.5/v1",
			model: "m",
			authorize: async () => ({ apiKey: "k", record: () => {} }),
		}),
	).toThrow();
});

it("adds the gateway's extra headers but never lets them replace the key", () => {
	const headers = new Headers();
	applyGatewayKey(
		headers,
		"https://openrouter.ai/api/v1/chat/completions",
		"sk-or-key",
		{
			"X-Title": "Tedix",
			Authorization: "Bearer other",
			"cf-aig-authorization": "Bearer other",
		},
	);
	expect(headers.get("x-title")).toBe("Tedix");
	expect(headers.get("authorization")).toBe("Bearer sk-or-key");
	expect(headers.get("cf-aig-authorization")).toBeNull();
});
