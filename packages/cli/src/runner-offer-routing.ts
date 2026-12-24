import {
	reportedRunnerCapability,
	runnerRequirements,
} from "@tedix/api-contract/utils/runner-requirements";
import {
	AgentRunDesktopTargetSchema,
	linkedDesktopCapability,
} from "@tedix/api-contract/schemas/work-agent-runs";
import { laneDispatchModelRequirement } from "@tedix/api-contract/schemas/work-execution";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { dirname } from "node:path";
import { agentTraits } from "./agent-traits";
import {
	assignedExecutor,
	keepsItsTool,
	requiredRepository,
	routingLabels,
} from "./lane-dispatch-assignment";
import type { DispatchItem } from "./lane-dispatch-projection";
import {
	LocalExecutorPreflightError,
	policyExecutors,
	type ExecutorAvailability,
	type LocalExecutor,
	type RoutingPolicy,
} from "./lane-routing";
import { machineDevicesPath } from "./machine-device";
import { machineToolsPaused } from "./machine-tools-audit";
import { machineToolsIdentity } from "./machine-tools-identity";
import type { PlacementWork } from "./scheduler-placement-capacity";

export type PlacementOffer = "rules" | "all";

export function placementWorkLabels(item: DispatchItem) {
	const { tags, size } = item.metadata ?? {};
	return {
		...routingLabels(item),
		tags: Array.isArray(tags)
			? tags.filter((tag): tag is string => typeof tag === "string")
			: [],
		size: typeof size === "string" ? size : undefined,
		deadline: item.deadline ?? item.dueDate ?? undefined,
	};
}

export function offerWork(
	item: DispatchItem,
	executor: string,
	context: {
		offer?: PlacementOffer;
		ownerEnv: NodeJS.ProcessEnv;
		machineWritesOff: boolean;
		hasRepository: () => boolean;
	},
): PlacementWork {
	const metadata = item.metadata ?? {};
	const block = metadata.runBlock;
	const capabilityBlock =
		isRecord(block) &&
		block.kind === "capability" &&
		block.version === item.version
			? block
			: undefined;
	const capabilities = Array.isArray(metadata.runnerCapabilities)
		? metadata.runnerCapabilities.filter(
				(capability): capability is string => typeof capability === "string",
			)
		: [];
	const needs = runnerRequirements(item);
	if (!needs)
		throw new LocalExecutorPreflightError(
			"Invalid required runner capabilities.",
		);
	capabilities.push(...needs);
	if (typeof capabilityBlock?.capability === "string")
		capabilities.push(
			reportedRunnerCapability(capabilityBlock.capability) ??
				capabilityBlock.capability,
		);
	const excludedExecutors = Array.isArray(capabilityBlock?.excludedExecutors)
		? capabilityBlock.excludedExecutors.filter(
				(excluded): excluded is string => typeof excluded === "string",
			)
		: undefined;
	const machine = machineToolsIdentity(context.ownerEnv);
	let linkedDesktopId: string | undefined;
	if (metadata.localDesktop !== undefined) {
		const desktop = AgentRunDesktopTargetSchema.safeParse(
			metadata.localDesktop,
		).data;
		if (
			!desktop ||
			process.platform !== "darwin" ||
			desktop.deviceId !== machine.deviceId ||
			!machine.write ||
			context.machineWritesOff ||
			machineToolsPaused(dirname(machineDevicesPath(context.ownerEnv)))
		)
			throw new LocalExecutorPreflightError(
				"Local desktop Work requires its linked Mac with machine writes on and machine tools resumed.",
			);
		linkedDesktopId = desktop.deviceId;
		capabilities.push(
			desktop.capability,
			linkedDesktopCapability(linkedDesktopId),
		);
	}
	return {
		executor,
		id: item.id,
		required: laneDispatchModelRequirement(metadata.laneDispatch),
		...placementWorkLabels(item),
		capabilities: [...new Set(capabilities)],
		nativeComputerUse: context.ownerEnv.TEDIX_RUNNER_COMPUTER_USE === "1",
		demoSurfaces: context.ownerEnv.TEDIX_QA_SURFACES?.split(",").map((s) =>
			s.trim(),
		),
		// Before claiming Auto, match the route's declared capabilities.
		// Already-assigned Work uses the principal's server-side grants.
		requiredCapabilities:
			assignedExecutor(item) === "any-local"
				? item.requiredCapabilities
				: undefined,
		excludedExecutors,
		machine: machine.machineName,
		linkedDesktopId,
		requiresBrowser: item.workKind === "browser",
		requiresRepository:
			Boolean(requiredRepository(item)) ||
			((item.workKind !== "research" ||
				metadata.requiresRepository !== false) &&
				context.hasRepository()),
		keepsTool: keepsItsTool(item),
	};
}

export function eligibleOfferExecutors(
	policy: RoutingPolicy,
	availability: Record<LocalExecutor, ExecutorAvailability>,
	identityApproval: (executor: LocalExecutor) => string | undefined,
) {
	const eligible = { ...availability };
	for (const executor of policyExecutors(policy)) {
		const reason = identityApproval(executor);
		if (reason) eligible[executor] = { available: false, reason };
	}
	return eligible;
}

export async function checkOfferPreflight(
	policy: RoutingPolicy,
	preflight: (
		executor: LocalExecutor,
		model: string | undefined,
	) => Promise<string | undefined>,
	executor: LocalExecutor,
	available: ExecutorAvailability,
): Promise<ExecutorAvailability> {
	const traits = agentTraits(executor);
	const models = new Set<string | undefined>();
	if (traits.skipsLocalPreflight) return available;
	if (traits.preflightPerModel) {
		for (const rule of policy.rules) {
			for (const route of rule.routes) {
				if (route.executor === executor)
					models.add(policy.opencodeModel ?? route.model);
			}
		}
	}
	if (!models.size)
		models.add(traits.preflightPerModel ? policy.opencodeModel : undefined);
	if (traits.preflightPerModel)
		for (const choice of policy.tools?.[executor]?.menu ?? [])
			models.add(choice.model);
	const modelFailures = new Map<string | undefined, string>();
	for (const model of models) {
		const failure = await preflight(executor, model);
		if (failure) modelFailures.set(model, failure);
	}
	if (modelFailures.size === models.size)
		return {
			available: false,
			preflightFailed: true,
			reason: [...new Set(modelFailures.values())].join("; "),
		};
	return modelFailures.size ? { ...available, modelFailures } : available;
}
