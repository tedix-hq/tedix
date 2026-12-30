import { type ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { isCodeModeAvailable } from "@tedix/mcp-shared/codemode";
import { withModelAuthoredCodeIsolation } from "@tedix/tedi-codemode-core/model-authored-code-loader";
import { CodeRunRefusal, executeMeteredCodeMode } from "./code-run-admission";
import type { ModelAuthoredLoaderCall } from "@tedix/tedi-codemode-core/model-authored-code-loader";
import { getByPath } from "./handlers/path-utils";
import type { ToolExecutionContext, RpcToolResult } from "./handler-types";

export async function executeCodeTransport(
	input: Record<string, unknown>,
	ctx: ToolExecutionContext<ToolConfig>,
	config: ToolConfig,
): Promise<RpcToolResult> {
	const { codeModule } = config;
	if (!codeModule) {
		return {
			data: { error: "codeModule is required for code transport" },
			status: 400,
		};
	}

	if (!isCodeModeAvailable(ctx.env)) {
		return {
			data: {
				error: "Code transport requires LOADER binding (Dynamic Workers)",
			},
			status: 501,
		};
	}

	try {
		return await executeMeteredCodeMode({
			env: ctx.env,
			organizationId: ctx.app.organizationId,
			executionId: `stored:${ctx.requestId}`,
			caller: ctx.callerIdentity,
			execute: (onLoad) =>
				runStoredCode(input, ctx, config, codeModule, onLoad),
		});
	} catch (error) {
		if (!(error instanceof CodeRunRefusal)) throw error;
		return {
			data: { error: error.message, code: error.code },
			status: 402,
		};
	}
}

async function runStoredCode(
	input: Record<string, unknown>,
	ctx: ToolExecutionContext<ToolConfig>,
	config: ToolConfig,
	codeModule: string,
	onLoad: (call: ModelAuthoredLoaderCall) => void,
): Promise<RpcToolResult> {
	const { DynamicWorkerExecutor } = await import("@cloudflare/codemode");
	// Loader binding is a WorkerLoader (internal codemode type, not exported)
	const loader = ctx.env.LOADER as any;
	const timeout = config.timeout ?? 30_000;

	const executor = new DynamicWorkerExecutor({
		loader: withModelAuthoredCodeIsolation(
			loader,
			{
				surface: "stored_tool_code",
				reason: "stored_tool_authored_invocation",
			},
			onLoad,
		),
		timeout,
		globalOutbound: null, // Network-isolated sandbox
	});
	const startTime = Date.now();

	// Wrap stored code to receive `args` and return a result
	const wrappedCode = `
const args = ${JSON.stringify(input)};
const __mod = (() => {
	${codeModule}
})();
const __fn = typeof __mod === "function" ? __mod
	: __mod && typeof __mod.default === "function" ? __mod.default
	: null;
return __fn ? await __fn(args) : __mod;
`;

	const logExecution = (error?: string) => {
		// Emit structured log for Tail Worker
		console.log(
			JSON.stringify({
				_cm: "exec",
				appId: ctx.appId,
				appSlug: ctx.app.slug,
				orgId: ctx.app.organizationId ?? "",
				organizationId: ctx.app.organizationId ?? "",
				userId: ctx.callerIdentity?.userId ?? "",
				tediId: ctx.callerIdentity?.tediId ?? "",
				authType: ctx.callerIdentity?.authType ?? "anonymous",
				executionId: ctx.executionId ?? ctx.requestId,
				traceId: ctx.traceId ?? ctx.requestId,
				toolCount: 0, // code transport doesn't use providers
				namespaceCount: 0,
				totalDurationMs: Date.now() - startTime,
				codeLength: codeModule.length,
				success: error === undefined,
				transport: "code",
				toolId: ctx.toolId,
				...(error !== undefined && { error: error.slice(0, 200) }),
			}),
		);
	};

	try {
		// Empty providers — code transport tools run standalone JS, not Code Mode with tool namespaces
		const result = await executor.execute(wrappedCode, []);

		const message = result.error ? String(result.error) : undefined;
		logExecution(message);

		if (message !== undefined) {
			return {
				data: {
					error: `Code execution failed: ${message.slice(0, 500)}`,
				},
				status: 500,
			};
		}

		let data: unknown = result.result;

		// Extract via responsePath if configured
		if (config.responsePath && data != null && typeof data === "object") {
			data = getByPath(data, config.responsePath) ?? data;
		}

		return { data, status: 200 };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		logExecution(message);
		return {
			data: { error: `Code transport failed: ${message.slice(0, 500)}` },
			status: 500,
		};
	}
}
