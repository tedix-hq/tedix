import { expect, it } from "vite-plus/test";
import { deployValues } from "./index";

// Fictional values only; real ones live outside this repository.
const values = {
	schemaVersion: 1,
	workers: { api: "api-example" },
	kv: { sessions: { id: "kv-id-example" } },
	vars: { shared: { LOG_LEVEL: "info" } },
};

it("throws for a missing key in production instead of falling back", () => {
	const live = deployValues({
		mode: "production",
		env: { TEDIX_DEPLOY_VALUES: JSON.stringify(values) },
	});
	expect(() => live.worker("os", "os")).toThrow(/missing key "workers\.os"/);
	expect(() => live.kv("logs", "p")).toThrow(/missing key "kv\.logs\.id"/);
	expect(() => live.vars("api", "NOPE", "x")).toThrow(
		/vars\.api\.NOPE.*vars\.shared\.NOPE/,
	);
});
