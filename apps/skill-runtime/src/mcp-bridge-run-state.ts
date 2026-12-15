type RunIdentity = { orgId: string; runId: string };

/**
 * Tools that answered and Code Mode routes recovered per run. Isolate-local
 * and bounded: a run that moves to another isolate can probe again.
 */
const MCP_RUN_STATES_MAX = 256;
type CodeModeRoute = { slug: string; namespace?: string };
const mcpStateByRun = new Map<
	string,
	{
		reachedTools: Set<string>;
		codeModeRoutes: Map<string, CodeModeRoute>;
	}
>();

function runKey(props: RunIdentity) {
	return `${props.orgId}:${props.runId}`;
}

function getOrCreateRunState(props: RunIdentity) {
	const key = runKey(props);
	let state = mcpStateByRun.get(key);
	if (!state) {
		if (mcpStateByRun.size >= MCP_RUN_STATES_MAX) {
			const oldest = mcpStateByRun.keys().next().value;
			if (oldest !== undefined) mcpStateByRun.delete(oldest);
		}
		state = { reachedTools: new Set(), codeModeRoutes: new Map() };
		mcpStateByRun.set(key, state);
	}
	return state;
}

export function rememberReachedTool(props: RunIdentity, tool: string) {
	getOrCreateRunState(props).reachedTools.add(tool);
}

export function reachedEarlierInRun(props: RunIdentity, tool: string) {
	return mcpStateByRun.get(runKey(props))?.reachedTools.has(tool) ?? false;
}

export function readCodeModeRoute(props: RunIdentity, namespace: string) {
	return mcpStateByRun.get(runKey(props))?.codeModeRoutes.get(namespace);
}

export function rememberCodeModeRoute(
	props: RunIdentity,
	namespace: string,
	route: CodeModeRoute,
) {
	getOrCreateRunState(props).codeModeRoutes.set(namespace, route);
}
