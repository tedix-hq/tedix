import { expect, it } from "vite-plus/test";
import { probeGateway } from "./gateway-probe";

it("probes a gateway in workerd without the unsupported error redirect mode", async () => {
	const result = await probeGateway({
		baseUrl: "https://gateway.example.test/v1",
		apiKey: "fixture-key",
	});
	expect(result.status).toBe("ok");
	expect(result.models).toEqual(["fixture-model"]);
	expect(result.call.ok).toBe(true);
});
