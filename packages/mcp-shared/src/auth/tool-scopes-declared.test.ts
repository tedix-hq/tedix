/**
 * Write capability is a declared column. The scope-tier classifier must read it
 * rather than `annotations` alone: a tool declared destructive with no upstream
 * annotations must not look harmless and fall through to a permissive wildcard.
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
		expect(scopes).not.toEqual([]);
	});
});
