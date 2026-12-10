import { expect, it } from "vite-plus/test";
import { customerGatewayModel } from "./customer-gateway";

it("refuses a private gateway address", () => {
	expect(() =>
		customerGatewayModel({
			baseUrl: "https://10.0.0.5/v1",
			model: "m",
			authorize: async () => ({ apiKey: "k", record: () => {} }),
		}),
	).toThrow();
});
