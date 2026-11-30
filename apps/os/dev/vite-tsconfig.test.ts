// @vitest-environment node
import { describe, expect, test } from "vite-plus/test";
import viteConfig from "../vite.config";

describe("tsconfig pin", () => {
	test("the app config pins its own tsconfig.json", async () => {
		const config = await viteConfig({
			command: "serve",
			mode: "development",
			isPreview: false,
		});
		expect(config.tsconfig).toBe("./tsconfig.json");
	});
});
