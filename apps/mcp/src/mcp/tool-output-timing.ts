import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";

const OUTPUT_TIMING_ENDPOINTS: ReadonlySet<string> = new Set([
	"osWorkspaces/outputs/get",
	"osWorkspaces/outputs/patch",
	"osWorkspaces/outputs/setSheetRange",
]);

// Stage laps for Output reads and saves, logged once under the call's trace.
export function startToolOutputTiming(
	toolId: string,
	config: ToolConfig,
	traceId: string | undefined,
) {
	const timings: Record<string, number> = {};
	let mark = performance.now();

	const lap = (stage: string) => {
		if (!OUTPUT_TIMING_ENDPOINTS.has(String(config.endpoint))) return;
		const now = performance.now();
		timings[stage] = Math.round(now - mark);
		mark = now;
	};

	return {
		lap,
		finish() {
			if (!OUTPUT_TIMING_ENDPOINTS.has(String(config.endpoint))) return;
			lap("finishMs");
			console.info({
				event: "os_output_gateway_timing",
				tool: toolId,
				endpoint: config.endpoint,
				...(traceId ? { traceId } : {}),
				...timings,
			});
		},
	};
}
