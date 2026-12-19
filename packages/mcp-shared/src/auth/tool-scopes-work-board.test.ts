import { expect, it } from "vite-plus/test";
import { inferToolNamespace } from "./tool-namespaces";
import {
	isMcpToolVisibleToCaller,
	resolveMcpToolRequiredScopes,
} from "./tool-scopes";

/**
 * Mirrors the live tenant aggregate that surfaced this: `enforcePolicies` off,
 * `authMode: "authenticated"`, and a `toolScopes` map that carries NO key for
 * any board tool — so resolution falls through to the namespace fallback.
 */
const tenantAggregateConfig = {
	enforcePolicies: false,
	authMode: "authenticated",
	toolScopes: { tedis: ["mcp:tedis.read"] },
};

function resolve(rawName: string): string[] {
	// Board tools reach a tenant gateway through the aggregated `tedix` app, so
	// the id is prefixed. `rawToolName` strips that prefix before the fallback
	// runs, which is exactly why an aggregate-prefixed rule cannot fix this.
	const toolId = `tedix__${rawName}`;
	return resolveMcpToolRequiredScopes(
		{ toolId, authRequired: false, visibility: "public" },
		inferToolNamespace(toolId),
		tenantAggregateConfig,
		{ fallbackOnAuthenticatedAuthMode: true },
	);
}

it("admits Work approval requests with Work write without granting decision authority", () => {
	const tool = { toolId: "tedix__propose_work_approval", authRequired: true };
	for (const annotations of [
		undefined,
		{ readOnlyHint: false, destructiveHint: false },
	]) {
		const shape = { ...tool, annotations };
		expect(
			resolveMcpToolRequiredScopes(shape, "work", tenantAggregateConfig),
		).toEqual(["mcp:work.write"]);
		expect(
			isMcpToolVisibleToCaller(shape, "work", tenantAggregateConfig, {
				authType: "external_agent",
				scopes: ["mcp:work.write"],
			}),
		).toBe(true);
		expect(
			isMcpToolVisibleToCaller(shape, "work", tenantAggregateConfig, {
				authType: "external_agent",
				scopes: ["mcp:work.read"],
			}),
		).toBe(false);
	}
	expect(resolve("decide_work_approval")).toEqual(["mcp:work.admin"]);
});

it("allows runner enrollment with Work read and write while requiring admin for runner policy edits", () => {
	const readWrite = {
		authType: "oauth",
		scopes: ["mcp:work.read", "mcp:work.write"],
	};
	const enrollment = {
		toolId: "external__create_external_agent_principal",
		toolTypeId: "rpc",
		config: {
			transport: "rpc",
			endpoint: "externalAgentIdentity/createPrincipal",
		},
		authRequired: true,
	};
	const setPolicy = {
		toolId: "dispatcher__set_runner_policy",
		toolTypeId: "rpc",
		config: { transport: "rpc", endpoint: "dispatcherHealth/setRunnerPolicy" },
		authRequired: true,
	};

	expect(
		isMcpToolVisibleToCaller(
			enrollment,
			"external",
			tenantAggregateConfig,
			readWrite,
		),
	).toBe(true);
	expect(
		isMcpToolVisibleToCaller(enrollment, "external", tenantAggregateConfig, {
			...readWrite,
			scopes: ["mcp:work.read"],
		}),
	).toBe(false);
	expect(
		resolveMcpToolRequiredScopes(
			setPolicy,
			"dispatcher",
			tenantAggregateConfig,
		),
	).toEqual(["mcp:work.admin"]);
	expect(
		isMcpToolVisibleToCaller(
			setPolicy,
			"dispatcher",
			tenantAggregateConfig,
			readWrite,
		),
	).toBe(false);
});
