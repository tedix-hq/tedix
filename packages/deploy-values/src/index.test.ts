import { expect, it } from "vite-plus/test";
import { deployValues } from "./index";

// Fictional values only; real ones live outside this repository.
const values = {
	schemaVersion: 1,
	workers: { api: "api-example" },
	d1: { core: { id: "d1-id-example", name: "core-example" } },
	vars: { shared: { LOG_LEVEL: "info" } },
};

it("throws for a missing key in production instead of falling back", () => {
	const live = deployValues({
		mode: "production",
		env: { TEDIX_DEPLOY_VALUES: JSON.stringify(values) },
	});
	expect(() => live.worker("os", "os")).toThrow(/missing key "workers\.os"/);
	expect(() => live.d1("logs", { id: "p", name: "p" })).toThrow(
		/missing key "d1\.logs\.id"/,
	);
	expect(() => live.vars("api", "NOPE", "x")).toThrow(
		/vars\.api\.NOPE.*vars\.shared\.NOPE/,
	);
});
