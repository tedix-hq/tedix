import { describe, expect, it, vi } from "vite-plus/test";
import { createAppRuntimeServerCall } from "./app-runtime-session";

const scope = {
	workspaceId: "workspace",
	gadgetId: "gadget",
	revisionId: "revision-1",
};
function fixture() {
	const api = {
		open: vi.fn(async () => ({
			session: "signed",
			revisionId: scope.revisionId,
			role: "use" as const,
			expiresAt: Math.floor(Date.now() / 1000) + 60,
		})),
		call: vi.fn(async () => ({ result: { decision: "Hilfreich" } })),
	};
	return { api, call: createAppRuntimeServerCall(api, scope) };
}
describe("app runtime session", () => {
	it("refuses a session for a different revision before executing", async () => {
		const { api, call } = fixture();
		api.open.mockResolvedValueOnce({
			session: "other",
			revisionId: "revision-2",
			role: "use",
			expiresAt: Date.now() / 1000 + 60,
		});
		await expect(call("rate", [])).rejects.toThrow("revision changed");
		expect(api.call).not.toHaveBeenCalled();
	});
});
