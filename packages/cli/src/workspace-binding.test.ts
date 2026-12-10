import { describe, expect, test } from "bun:test";
import { sessionWorkspaceDrift } from "./workspace-binding";

const BASE = {
	externalSessionKey: "claude-code:abc123",
	resolvedWorkspace: "tedix",
	workspaceWasExplicit: false,
	sessionWorkspaces: ["tedix"],
};

describe("sessionWorkspaceDrift", () => {
	/**
	 * The reported hazard: a concurrent session rewrote the shared selection, so
	 * a bare command resolved somewhere this session never started.
	 */
	test("refuses a session whose workspace drifted underneath it", () => {
		const message = sessionWorkspaceDrift({
			...BASE,
			resolvedWorkspace: "acme-chat-recovery",
		});
		expect(message).not.toBeNull();
		expect(message).toContain("acme-chat-recovery");
		expect(message).toContain("tedix");
		expect(message).toContain("claude-code:abc123");
	});
});
