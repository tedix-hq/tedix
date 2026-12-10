/**
 * Write capability is a declared column. These classifiers must read it rather
 * than `annotations` alone: a tool declared destructive with no upstream
 * annotations must not look harmless to them. Neither is an approval bypass;
 * they are wrong-answer surfaces. One picks the required scope tier, the other
 * decides whether a destructive call may be deferred to run asynchronously
 * under replayed authority.
 */

import { describe, expect, it } from "vite-plus/test";
import { resolveMcpToolRequiredScopes } from "./tool-scopes";

/** The row shape declared capability exists for: a declaration, no annotations. */
const declaredDestructive = {
	toolId: "cms_provision_service_key",
	annotations: null,
	writeCapability: "destructive",
} as never;

/**
 * A config that would hand this tool an empty scope set — i.e. no scope
 * required — unless something classifies it as dangerous.
 */
const permissiveConfig = { toolScopes: { "*": [] } };

describe("required scope tier follows the declaration", () => {
	it("does not hand a declared-destructive tool an empty scope set", () => {
		const scopes = resolveMcpToolRequiredScopes(
			declaredDestructive,
			"cms",
			permissiveConfig,
		);
		// Dangerous tools must not fall through to the permissive wildcard.
		expect(scopes).not.toEqual([]);
	});
});
