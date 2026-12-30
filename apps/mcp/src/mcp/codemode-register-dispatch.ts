import { executeMeteredCodeMode } from "./code-run-admission";
import { type ServerContext } from "./server-context";
import {
	type CodeModeExecutionRefs,
	withInnerErrorTransport,
	namespaceGlobalsPrelude,
} from "./codemode-execution";
import {
	type DynamicWorkerExecutor,
	type ResolvedProvider,
} from "@cloudflare/codemode";
import { createGatewayCodeModeExecutor } from "./codemode-worker";
import { extractCodeModeExecutionNamespacesFromCode } from "./code-mode-namespaces";
import { runWithTelemetrySpan } from "@tedix/worker-kit/telemetry";
import {
	dispatchCodeModeCall,
	literalCodeModeCall,
	type StatelessCodeModeRunResult,
	runStatelessCodeMode,
} from "@tedix/tedi-codemode-core/run-stateless-code";
import type { ModelAuthoredLoaderCall } from "@tedix/tedi-codemode-core/model-authored-code-loader";
import { tracing } from "cloudflare:workers";
import { skipsCreditAdmission } from "./codemode-credit-admission";

export function runRegisteredCodeMode({
	serverCtx,
	executionRefs,
	executionId,
	organizationId,
	code,
	invocation,
	builtins,
	builtinNames,
	getExecutionProviders,
	loader,
	timeout,
	modules,
	namespaceOverrides,
	platformOwners,
}: {
	serverCtx: ServerContext;
	executionRefs: CodeModeExecutionRefs;
	executionId: string;
	organizationId: ServerContext["app"]["organizationId"];
	code: string;
	invocation: { callable: string; args: Record<string, unknown> } | undefined;
	builtins: ResolvedProvider[];
	builtinNames: ReadonlySet<string>;
	getExecutionProviders: () => ResolvedProvider[];
	loader: WorkerLoader;
	timeout: number;
	modules: Record<string, string> | undefined;
	namespaceOverrides: Record<string, string> | undefined;
	platformOwners: ReadonlyMap<string, string>;
}) {
	// Workers custom spans are beta: diagnostic timing only, never an
	// SLO gate or proof artifact. IDs identify the execution; code and
	// returned values stay out of span attributes.
	return runWithTelemetrySpan<StatelessCodeModeRunResult>(
		(callback) => tracing.enterSpan("tedix.mcp.code_exec", callback),
		async (span) => {
			span.setAttribute("tedix.trace_id", serverCtx.traceId);
			span.setAttribute("tedix.app_id", serverCtx.appId);
			span.setAttribute("tedix.execution_id", executionId);
			let direct:
				| {
						callable: string;
						fn: ResolvedProvider["fns"][string];
						args: string;
				  }
				| undefined;
			let providers: ResolvedProvider[] = [];
			let workerProviders = (selected: ResolvedProvider[]) => selected;
			if (invocation) {
				const [namespace, name] = invocation.callable.split(".");
				// Built-in helpers win over a same-named tool namespace, as
				// they do in a program; provider names are otherwise unique.
				const match = getExecutionProviders().find(
					(provider) =>
						provider.name === namespace && Object.hasOwn(provider.fns, name!),
				);
				if (!match)
					return {
						result: undefined,
						error: "Structured callable is unavailable",
					};
				direct = {
					callable: invocation.callable,
					fn: match.fns[name!]!,
					args: JSON.stringify([invocation.args]),
				};
			} else {
				const executionNamespaces =
					extractCodeModeExecutionNamespacesFromCode(code);
				const builtinsOnly =
					executionNamespaces !== null &&
					[...executionNamespaces].every((name) => builtinNames.has(name));
				const allProviders = builtinsOnly ? builtins : getExecutionProviders();
				const unknownNamespace =
					executionNamespaces &&
					[...executionNamespaces].some(
						(name) => !allProviders.some((provider) => provider.name === name),
					);
				providers =
					executionNamespaces === null || unknownNamespace
						? allProviders
						: allProviders.filter(
								(provider) =>
									builtinNames.has(provider.name) ||
									executionNamespaces.has(provider.name),
							);
				// Only the sandbox needs transport preludes. Keep plain provider
				// bindings available for literal dispatch.
				workerProviders = (selected) => {
					const globalsPrelude = namespaceGlobalsPrelude(
						allProviders.map((provider) => provider.name),
					);
					return selected.map((provider) =>
						provider.name === "discover"
							? {
									...provider,
									prelude: [provider.prelude, globalsPrelude]
										.filter(Boolean)
										.join("\n"),
								}
							: builtinNames.has(provider.name)
								? provider
								: withInnerErrorTransport(provider),
					);
				};
				direct = literalCodeModeCall(code, providers);
			}
			const run = (onLoad: (call: ModelAuthoredLoaderCall) => void) =>
				direct
					? dispatchCodeModeCall(
							direct.fn,
							direct.args,
							timeout,
							`Execution timed out after ${timeout}ms`,
						)
					: runStatelessCodeMode({
							code,
							executor: {
								execute: (
									...args: Parameters<DynamicWorkerExecutor["execute"]>
								) =>
									createGatewayCodeModeExecutor(
										{ loader, timeout, modules },
										{
											organizationId,
											appId: serverCtx.appId,
											caller: serverCtx.callerIdentity,
											ownerHostSessionId:
												executionRefs.ownerHostSession?.sessionId,
										},
										(call) => {
											executionRefs.workerLoads += 1;
											onLoad(call);
										},
									).execute(
										args[0],
										Array.isArray(args[1]) ? workerProviders(args[1]) : args[1],
									),
							},
							providers,
						});
			// Discovery and billing recovery must work at the credit limit;
			// the API still decides who may read billing or lift the limit.
			if (
				direct &&
				skipsCreditAdmission(
					serverCtx,
					namespaceOverrides,
					platformOwners,
					direct.callable,
				)
			)
				return run(() => {});
			// Every other run uses one unit of the tool allowance, even when
			// literal dispatch needs no Worker load.
			return executeMeteredCodeMode({
				env: serverCtx.env,
				organizationId,
				executionId,
				caller: serverCtx.callerIdentity,
				agentSessionId: executionRefs.ownerHostSession?.sessionId ?? null,
				waitUntil: (promise) => serverCtx.ctx.waitUntil(promise),
				execute: run,
			});
		},
	);
}
