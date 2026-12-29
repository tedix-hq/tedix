import {
	WorkspaceConnectionSetupActionSchema,
	type WorkspaceConnectionSetupAction,
} from "@tedix/api-contract/schemas/workspace-connection-setup";
import { wrapBinding } from "@tedix/agent-governance/wrap-binding";
import { CallNotApplied, parseInput } from "../call-failure";
import type { BindingDeps } from "../bindings";
import { connectionHandoff } from "../connection-handoffs";
import { bindingCommon } from "./common";

export const CONNECTIONS_UNAVAILABLE =
	"Connections and tools can be managed only when the person sends the message in their own private workspace.";

export function parseConnectionCall(
	action: WorkspaceConnectionSetupAction["action"],
	input: unknown,
): WorkspaceConnectionSetupAction {
	return parseInput(WorkspaceConnectionSetupActionSchema, {
		...(input as object | undefined),
		action,
	});
}

/**
 * The accounts, installed apps and tools the sender may see and change. The
 * API applies the sender's own access on every call.
 */
export function buildConnectionsBinding(deps: BindingDeps) {
	const send =
		(action: WorkspaceConnectionSetupAction["action"]) => (input?: unknown) => {
			if (!deps.connectionSetup)
				throw new CallNotApplied(CONNECTIONS_UNAVAILABLE);
			return deps.connectionSetup(parseConnectionCall(action, input));
		};
	const read = { riskTier: "read", blastRadius: "none" } as const;
	const change = {
		riskTier: "bounded_write",
		blastRadius: "single_resource",
	} as const;
	return wrapBinding(
		{
			accounts: send("accounts"),
			apps: send("apps"),
			tools: send("tools"),
			readTool: send("readTool"),
			serverStatus: send("serverStatus"),
			catalog: send("catalog"),
			secretNames: send("secretNames"),
			handoff: async (input: unknown) =>
				parseInput({ parse: connectionHandoff }, input),
			setTool: send("setTool"),
			setAppAvailability: send("setAppAvailability"),
			renameAccount: send("renameAccount"),
			installApp: send("installApp"),
		},
		{
			...bindingCommon(deps),
			resource: "connections",
			methods: {
				accounts: read,
				apps: read,
				tools: read,
				readTool: read,
				serverStatus: read,
				catalog: read,
				secretNames: read,
				handoff: read,
				setTool: change,
				setAppAvailability: change,
				renameAccount: change,
				installApp: change,
			},
		},
	);
}
