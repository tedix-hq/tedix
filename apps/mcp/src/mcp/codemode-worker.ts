import { createHash } from "node:crypto";
import { DynamicWorkerExecutor } from "@cloudflare/codemode";
import {
	withModelAuthoredCodeIsolation,
	type ModelAuthoredLoaderCall,
} from "@tedix/tedi-codemode-core/model-authored-code-loader";
import type { CallerIdentity } from "./caller-identity";

const ENTRYPOINT = "__tedix_gateway_executor__.js";

// The SDK assigns console collectors to the isolate's console during evaluate.
// Route those assignments and the namespace aliases through the current RPC
// invocation so overlapping evaluations never pick up each other's bindings.
const gatewayEntrypoint = `
import { AsyncLocalStorage } from "node:async_hooks";
import Executor from "./executor.js";
const requestScope = new AsyncLocalStorage();

for (const method of ["log", "warn", "error"]) {
  const original = console[method];
  Object.defineProperty(console, method, {
    configurable: true, enumerable: true,
    get() { return requestScope.getStore()?.console[method] ?? original; },
    set(value) {
      const request = requestScope.getStore();
      if (request) request.console[method] = value;
    },
  });
}

export default class GatewayExecutor extends Executor {
  evaluate(...args) {
    return requestScope.run({ console: Object.create(null), namespaces: new Map() },
      () => super.evaluate(...args));
  }

  setGatewayNamespaces(entries) {
    const namespaces = requestScope.getStore().namespaces;
    for (const [name, getter] of entries) {
      namespaces.set(name, getter);
      try {
        Object.defineProperty(globalThis, name, {
          configurable: true, enumerable: false,
          get: () => requestScope.getStore()?.namespaces.get(name)?.(),
        });
      } catch {}
    }
  }
}
`;

interface GatewayCodeModeIdentity {
	organizationId: string | null | undefined;
	appId: string;
	caller: CallerIdentity | undefined;
	ownerHostSessionId?: string;
}

function reuseScope(input: GatewayCodeModeIdentity) {
	const { organizationId, caller } = input;
	const target = caller?.connectDefaultOrganization;
	// Shared service credentials and API keys have no reliably unique caller
	// identity here. They keep the anonymous, fresh execution path.
	if (
		!(target || organizationId || caller?.organizationId) ||
		!caller ||
		caller.authType === "anonymous" ||
		caller.authType === "service" ||
		caller.authType === "apiKey" ||
		!(caller.userId || caller.tediId || caller.externalAgentPrincipalId)
	)
		return;

	return {
		appId: input.appId,
		organizationId,
		targetOrganizationId: target?.organizationId,
		callerOrganizationId: caller.organizationId,
		authType: caller.authType,
		credentialMode: caller.credentialMode,
		userId: caller.userId,
		tediId: caller.tediId,
		clientId: caller.clientId,
		externalAgentPrincipalId: caller.externalAgentPrincipalId,
		externalAgentSessionId: caller.externalAgentSessionId,
		ownerHostSessionId: input.ownerHostSessionId,
		consentResourceId: caller.humanMcpConsentResourceId,
		consentRevision: caller.humanMcpConsentRevision,
		scopes: caller.scopes?.slice().sort(),
		allowedTools: caller.allowedTools?.slice().sort(),
		mcpEndpoints: caller.mcpEndpoints?.slice().sort(),
		verifiedOrganizations: caller.verifiedMultiOrgOrganizations
			?.map((entry) => entry.organizationId)
			.sort(),
	};
}

function withGatewayEntrypoint(loader: WorkerLoader): WorkerLoader {
	return {
		get: (name, factory) => loader.get(name, factory),
		load(code) {
			let mainModule = ENTRYPOINT;
			while (Object.hasOwn(code.modules, mainModule))
				mainModule = "_" + mainModule;
			return loader.load({
				...code,
				mainModule,
				modules: { ...code.modules, [mainModule]: gatewayEntrypoint },
			});
		},
	};
}

export function createGatewayCodeModeExecutor(
	options: Pick<
		ConstructorParameters<typeof DynamicWorkerExecutor>[0],
		"loader" | "timeout" | "modules"
	>,
	identity: GatewayCodeModeIdentity,
	onLoad?: (call: ModelAuthoredLoaderCall) => void,
): DynamicWorkerExecutor {
	const scope = reuseScope(identity);
	return new DynamicWorkerExecutor({
		...options,
		globalOutbound: null,
		loader: withGatewayEntrypoint(
			withModelAuthoredCodeIsolation(
				options.loader,
				{
					surface: "gateway_model_code",
					reason: "gateway_model_authored_invocation",
				},
				onLoad,
				(code) => {
					// A cached manifest must never hold a request's capability bindings.
					if (
						!scope ||
						code.env !== undefined ||
						code.globalOutbound !== null ||
						code.tails !== undefined ||
						code.streamingTails !== undefined ||
						Object.values(code.modules).some(
							(module) => typeof module !== "string",
						)
					)
						return;
					return (
						"cm:" +
						createHash("sha256")
							.update(JSON.stringify([scope, code]))
							.digest("hex")
					);
				},
			),
		),
	});
}
