import { linkedDesktopCapability } from "@tedix/api-contract/schemas/work-agent-runs";
import {
	capabilityKeys,
	findMissingCapability,
} from "@tedix/api-contract/utils/capability-match";
import {
	runnerCapabilitySchema,
	type RunnerModelChoice,
	type RoutingPolicy,
} from "@tedix/api-contract/schemas/runner-routing";
import { agentCapabilities } from "./agent-adapters";
import { agentTraits } from "./agent-traits";
import type { RoutingWork } from "./lane-route-pool";
import type { ExecutorAvailability } from "./lane-routing";

export function placementCapabilitiesFor(
	work: RoutingWork,
	route: RoutingPolicy["rules"][number]["routes"][number],
	probe: ExecutorAvailability,
	choice: RunnerModelChoice | undefined,
) {
	const traits = agentTraits(route.executor);
	const capabilities = new Set([
		...(route.capabilities ?? []),
		...(choice?.capabilities ?? []),
	]);
	// Shared route settings describe the model/harness, not the local host.
	if (!work.nativeComputerUse || traits.remoteTurn)
		capabilities.delete("computer-use");
	// An organization-wide route declaration alone does not establish
	// that this machine has a dedicated, authorized demo environment.
	for (const surface of ["web", "desktop"]) {
		if (
			!work.demoSurfaces?.includes(surface) ||
			(surface === "desktop" && process.platform !== "darwin")
		)
			capabilities.delete(`demo-${surface}`);
	}
	const adapter = agentCapabilities(route.executor);
	if (adapter) {
		if (adapter.resume !== "none" && !traits.skipsInterruptedWorkResume)
			capabilities.add("resume");
		else capabilities.delete("resume");
		if (adapter.interrupt) capabilities.add("interrupt");
		else capabilities.delete("interrupt");
	}
	if (work.machine) capabilities.add(`machine:${work.machine}`);
	if (
		work.linkedDesktopId &&
		!traits.remoteTurn &&
		!traits.hostedMultiProvider &&
		adapter
	)
		capabilities.add(linkedDesktopCapability(work.linkedDesktopId));
	if (traits.hostedMultiProvider && probe.t3) {
		capabilities.add(`t3-environment:${probe.t3.environmentId}`);
		if (probe.t3.capabilities.includes("browser-use"))
			capabilities.add("browser");
		else {
			capabilities.delete("browser-use");
			capabilities.delete("browser");
		}
	}
	if (capabilities.has("browser-use")) capabilities.add("browser");
	if (
		work.requiresBrowser &&
		!capabilities.has("browser") &&
		!capabilities.has("computer-use")
	)
		return {
			reason: `${route.executor}: has no browser or computer use capability`,
		};
	const missing = work.capabilities?.find((need) => !capabilities.has(need));
	if (missing)
		return {
			reason: `${route.executor}: lacks required capability ${missing}`,
		};
	if (work.requiredCapabilities?.length) {
		const missing = findMissingCapability(
			work.requiredCapabilities,
			capabilityKeys(capabilities),
		);
		if (missing !== undefined)
			return {
				reason: `${route.executor}: lacks required capability ${missing}`,
			};
	}
	return {
		capabilities: runnerCapabilitySchema.options.filter((name) =>
			capabilities.has(name),
		),
	};
}
