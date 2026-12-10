import { expect, it } from "vite-plus/test";
import { tediDuplicateDefaults } from "@/components/create-tedi-page";

it("duplicates role, model and tool policy but nothing sensitive", () => {
	const toolPolicy = { mode: "allowlist" } as never;
	const defaults = tediDuplicateDefaults({
		id: "t1",
		name: "Scout",
		displayName: null,
		personality: "Role: Researcher",
		language: "de",
		timezone: "UTC",
		toolPolicy,
		runtimeOverrides: { agents: { defaults: { model: { primary: "m/x" } } } },
		channels: { telegram: { enabled: true, botId: "1" } },
	} as never);
	expect(defaults).toEqual({
		name: "Scout copy",
		displayName: "",
		personality: "Role: Researcher",
		language: "de",
		timezone: "UTC",
		model: "m/x",
		toolPolicy,
	});
});
