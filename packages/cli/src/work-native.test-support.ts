import type { TedixHomeClient } from "./home-client";
import { WORK_NATIVE_ENDPOINTS } from "./work-native-endpoints";

export const TEST_ORG = "99999999-9999-4999-8999-999999999999";

function nativeDescriptorFixture(callable: string) {
	const tool = callable.slice(callable.indexOf(".") + 1);
	return {
		name: `configured_${callable.replace(".", "__")}`,
		toolRowId: `row-${tool}`,
		endpoint: WORK_NATIVE_ENDPOINTS[tool] ?? "unknown",
		eligible: true,
		authorized: true,
		schemaFreshness: {
			source: "orpc",
			sourceRef: WORK_NATIVE_ENDPOINTS[tool] ?? "unknown",
			sourceHash: "fixture-hash",
			syncedAt: "2026-10-07T12:00:00Z",
		},
	};
}
export function nativeBootstrapFixture() {
	const catalog = (name: string, endpoint: string) => ({
		...nativeDescriptorFixture(name),
		name,
		endpoint,
		schemaFreshness: {
			source: "catalog",
			sourceRef: endpoint,
			sourceHash: "fixture-hash",
			syncedAt: "2026-10-07T12:00:00Z",
		},
	});
	return {
		nativeContext: {
			version: 1,
			surface: "mcp-gateway",
			appId: "fixture-app",
			appSlug: "fixture",
			organizationId: TEST_ORG,
			actor: { authType: "user" },
			nativeTransportAvailable: true,
		},
		nativeCatalog: {
			status: "usable",
			search: catalog("catalog_search", "catalog/search"),
			describe: catalog("catalog_describe", "catalog/describe"),
		},
	};
}

/** A gateway that offers every Work tool and records what it is sent. */
export function nativeClientFixture(
	respond: (source: string) => unknown,
	bootstrap?: () => unknown,
) {
	/** Each tool call as `namespace.tool(<JSON arguments>)`. */
	const sources: string[] = [];
	const nativeCalls: Array<{
		name: string;
		args: Record<string, unknown>;
	}> = [];
	const descriptors = new Map<
		string,
		ReturnType<typeof nativeDescriptorFixture>
	>();
	const invoke = async (name: string, args: Record<string, unknown>) => {
		nativeCalls.push({ name, args });
		if (name === "get_info")
			return bootstrap ? bootstrap() : nativeBootstrapFixture();
		if (name === "catalog_search") {
			const callable = `${args.namespace}.${args.query}`;
			const descriptor = nativeDescriptorFixture(callable);
			descriptors.set(descriptor.name, descriptor);
			return {
				results: [
					{
						callable,
						authorized: true,
						native: descriptor,
						...(args.includeOutputSchema === true ? { outputSchema: {} } : {}),
					},
				],
			};
		}
		if (name === "catalog_describe") {
			const callable = String(args.callable);
			const native = nativeDescriptorFixture(callable);
			return {
				callable,
				authorized: true,
				native,
				schemaFreshness: native.schemaFreshness,
				parameters: { type: "object", additionalProperties: true },
				outputSchema: {},
			};
		}
		const descriptor = descriptors.get(name);
		if (!descriptor) throw new Error(`Unresolved native fixture tool ${name}`);
		const callable = name.slice("configured_".length).replace("__", ".");
		const source = `${callable}(${JSON.stringify(args)})`;
		sources.push(source);
		return await respond(source);
	};
	const client = {
		callTool: invoke,
		callToolWithDestructiveApproval: (
			name: string,
			args: Record<string, unknown>,
		) => invoke(name, args),
		getTimeoutMs: () => 60_000,
	} as unknown as TedixHomeClient;
	return { client, nativeCalls, sources };
}
