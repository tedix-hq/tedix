import { describe, expect, it } from "vite-plus/test";

import { routeOffered } from "./runner-providers";
import type { RunnerProviders } from "../schemas/runner-policy";

const providers = {
	codex: {
		name: "Codex",
		enabled: true,
		efforts: ["low", "medium", "high"],
		models: {},
	},
} as unknown as RunnerProviders;

describe("routeOffered", () => {
	it("never offers an effort the provider no longer lists", () => {
		const route = { tool: "codex", model: "gpt-6.2" };
		expect(routeOffered(providers, { ...route, effort: "max" })).toBe(false);
		expect(routeOffered(providers, { ...route, effort: "high" })).toBe(true);
		expect(routeOffered(providers, { ...route, effort: "model-default" })).toBe(
			true,
		);
	});
});
