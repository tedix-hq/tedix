import { describe, expect, it } from "vite-plus/test";
import { catalogBaseAppAutoSyncEnabled } from "./mcp-scan-workflow";

describe("catalogBaseAppAutoSyncEnabled", () => {
	it("preserves explicit manual sync in object and serialized settings", () => {
		const metadata = { mcpConfig: { autoSync: false } };
		expect(catalogBaseAppAutoSyncEnabled(metadata)).toBe(false);
		expect(catalogBaseAppAutoSyncEnabled(JSON.stringify(metadata))).toBe(false);
	});
});
