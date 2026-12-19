import { McpStructuredInvocationSchema } from "@tedix/api-contract/schemas/mcp-native-transport";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { readJsonRpcBody } from "./json-rpc-envelope";

export async function extractRequestedCodeModeNamespaces(
	request: Request,
): Promise<Set<string> | null> {
	const body = await readJsonRpcBody(request);
	if (body?.method !== "tools/call") return null;
	const params = isRecord(body.params) ? body.params : {};
	if (params.name !== "code") return null;
	const args = isRecord(params.arguments) ? params.arguments : {};
	if (args.invocation !== undefined) {
		const invocation = McpStructuredInvocationSchema.safeParse(args.invocation);
		if (!invocation.success || args.code !== undefined) return new Set();
		if (invocation.data.callable === "home.read_turn_context")
			return new Set(["home", "os", "work", "agent"]);
		if (invocation.data.callable === "home.read_work_boundary")
			return new Set(["home", "work", "projects", "tedis"]);
		const namespace = invocation.data.callable.split(".")[0]!;
		return ["discover", "flow", "ui", "codemode"].includes(namespace)
			? null
			: new Set([namespace]);
	}
	const code = typeof args.code === "string" ? args.code : "";
	if (!code) return new Set();
	const { extractCodeModeProviderNamespacesFromCode } =
		await import("./mcp/code-mode-namespaces");
	const namespaces = extractCodeModeProviderNamespacesFromCode(code);
	if (namespaces?.has("home")) {
		if (/\bhome\.read_turn_context\s*\(/.test(code))
			for (const namespace of ["os", "work", "agent"])
				namespaces.add(namespace);
		if (/\bhome\.read_work_boundary\s*\(/.test(code))
			for (const namespace of ["work", "projects", "tedis"])
				namespaces.add(namespace);
	}
	return namespaces;
}

/**
 * Namespaces a `code` call reaches directly: the structured invocation's own
 * namespace, or the undeclared names a program calls. Empty for anything else.
 */
export async function extractDirectlyCalledCodeModeNamespaces(
	request: Request,
): Promise<Set<string>> {
	const body = await readJsonRpcBody(request);
	if (body?.method !== "tools/call") return new Set();
	const params = isRecord(body.params) ? body.params : {};
	if (params.name !== "code") return new Set();
	const args = isRecord(params.arguments) ? params.arguments : {};
	if (args.invocation !== undefined) {
		const invocation = McpStructuredInvocationSchema.safeParse(args.invocation);
		return invocation.success && args.code === undefined
			? new Set([invocation.data.callable.split(".")[0]!])
			: new Set();
	}
	if (typeof args.code !== "string" || !args.code) return new Set();
	const { directlyCalledCodeModeNamespaces } =
		await import("./mcp/code-mode-namespaces");
	return directlyCalledCodeModeNamespaces(args.code);
}

export async function extractDirectToolCallArguments(
	request: Request,
): Promise<Record<string, unknown>> {
	const body = await readJsonRpcBody(request);
	const params = isRecord(body?.params) ? body.params : {};
	return isRecord(params.arguments) ? params.arguments : {};
}
