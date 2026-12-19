import { describe, expect, it } from "vite-plus/test";
import { describeAlarmsConformance } from "./conformance-alarms";
import { describeBindingsConformance } from "./conformance-bindings";
import { describeEventsConformance } from "./conformance-events";
import { describeSandboxConformance } from "./conformance-sandbox";
import { describeStorageConformance } from "./conformance-storage";
import type { AgentRuntimeConformanceHarness } from "./conformance-harness";

export type { AgentRuntimeConformanceHarness } from "./conformance-harness";

/**
 * The one behaviour contract every implementation passes. Each test uses its
 * own object id, so tests never share state.
 */
export function describeAgentRuntimeConformance(
	label: string,
	harness: AgentRuntimeConformanceHarness,
): void {
	let counter = 0;
	const fresh = () => `${label}-${Date.now()}-${(counter += 1)}`;

	describe(`${label} agent runtime`, () => {
		it("reports its object id and jurisdiction", async () => {
			const id = fresh();
			const seen = await harness.withRuntime(id, async (runtime) => ({
				objectId: runtime.objectId,
				jurisdiction: runtime.jurisdiction,
			}));
			expect(seen).toEqual({
				objectId: id,
				jurisdiction: harness.jurisdiction,
			});
		});

		describeStorageConformance(harness, fresh);
		describeBindingsConformance(harness, fresh);
		describeSandboxConformance(harness, fresh);
		describeEventsConformance(harness, fresh);
		describeAlarmsConformance(harness, fresh);
	});
}
