import { asRecord } from "@tedix/api-contract/utils/is-record";

const EFFORT_RE = /^(none|low|medium|high|xhigh|max)$/;
const VARIANT_RE =
	/^(?<base>.+?)-(?<effort>none|low|medium|high|xhigh|max)(?:-(?<speed>fast|priority|lightning))?(?<sidekick>-sidekick-.+)?$/;

function extractOptionValues(options: unknown): string[] {
	if (!Array.isArray(options)) return [];
	const values: string[] = [];
	for (const entry of options) {
		const record = asRecord(entry);
		if (!record) continue;
		if (typeof record.value === "string" && record.value) {
			values.push(record.value);
		} else if (Array.isArray(record.options)) {
			values.push(...extractOptionValues(record.options));
		}
	}
	return values;
}

interface AcpModelState {
	configId?: string;
	current?: string;
	available: string[];
	thoughtLevelConfigId?: string;
	thoughtLevel?: string;
	speedConfigId?: string;
	speed?: string;
	resolved?: string;
}

function composeAcpModelId(state: {
	current?: string;
	thoughtLevel?: string;
	speed?: string;
}): string | undefined {
	if (!state.current) return undefined;
	const match = VARIANT_RE.exec(state.current);
	if (!match?.groups) return state.current;
	const base = match.groups.base!;
	const effort =
		state.thoughtLevel && EFFORT_RE.test(state.thoughtLevel)
			? state.thoughtLevel
			: match.groups.effort!;
	const sidekick = match.groups.sidekick ?? "";
	let speedSuffix = match.groups.speed ? `-${match.groups.speed}` : "";
	if (state.speed === "standard") {
		speedSuffix = "";
	} else if (state.speed === "ultrafast") {
		speedSuffix = "-lightning";
	} else if (state.speed === "fast") {
		speedSuffix =
			base.startsWith("gpt-") || (base.startsWith("fusion-gpt-") && !sidekick)
				? "-priority"
				: "-fast";
	}
	return `${base}-${effort}${speedSuffix}${sidekick}`;
}

export function readAcpModelState(
	payload: Record<string, unknown>,
): AcpModelState {
	const options = Array.isArray(payload.configOptions)
		? payload.configOptions.map(asRecord)
		: [];
	const modelOption = options.find((option) => option?.category === "model");
	const thoughtOption = options.find(
		(option) =>
			option?.category === "thought_level" || option?.id === "thought_level",
	);
	const speedOption = options.find((option) => option?.id === "speed");
	const configId =
		typeof modelOption?.id === "string" && modelOption.id
			? modelOption.id
			: undefined;
	const currentValue =
		asRecord(payload.models)?.currentModelId ?? modelOption?.currentValue;
	const current =
		typeof currentValue === "string" && currentValue ? currentValue : undefined;
	const available = extractOptionValues(modelOption?.options);
	const thoughtLevelConfigId =
		typeof thoughtOption?.id === "string" && thoughtOption.id
			? thoughtOption.id
			: undefined;
	const thoughtLevel =
		typeof thoughtOption?.currentValue === "string" &&
		thoughtOption.currentValue
			? thoughtOption.currentValue
			: undefined;
	const speedConfigId =
		typeof speedOption?.id === "string" && speedOption.id
			? speedOption.id
			: undefined;
	const speed =
		typeof speedOption?.currentValue === "string" && speedOption.currentValue
			? speedOption.currentValue
			: undefined;
	return {
		configId,
		current,
		available,
		thoughtLevelConfigId,
		thoughtLevel,
		speedConfigId,
		speed,
		resolved: composeAcpModelId({ current, thoughtLevel, speed }),
	};
}

export function mergeAcpModelState(
	previous: AcpModelState,
	next: AcpModelState,
): AcpModelState {
	const merged = {
		configId: next.configId ?? previous.configId,
		current: next.current ?? previous.current,
		available: next.available.length ? next.available : previous.available,
		thoughtLevelConfigId:
			next.thoughtLevelConfigId ?? previous.thoughtLevelConfigId,
		thoughtLevel: next.thoughtLevel ?? previous.thoughtLevel,
		speedConfigId: next.speedConfigId ?? previous.speedConfigId,
		speed: next.speed ?? previous.speed,
	};
	return { ...merged, resolved: composeAcpModelId(merged) };
}

export function findMatchingFamilyOption(
	requestedModel: string,
	available: string[],
):
	| {
			modelOption: string;
			thoughtLevel?: string;
			speed?: string;
	  }
	| undefined {
	if (available.includes(requestedModel)) {
		return { modelOption: requestedModel };
	}
	const requested = VARIANT_RE.exec(requestedModel);
	if (!requested?.groups) return undefined;
	const targetBase = requested.groups.base!;
	const targetSidekick = requested.groups.sidekick ?? "";
	const match = available.find((candidate) => {
		const parsed = VARIANT_RE.exec(candidate);
		return (
			parsed?.groups?.base === targetBase &&
			(parsed.groups.sidekick ?? "") === targetSidekick
		);
	});
	if (!match) return undefined;
	const speed =
		requested.groups.speed === "lightning"
			? "ultrafast"
			: requested.groups.speed === "fast" ||
				  requested.groups.speed === "priority"
				? "fast"
				: "standard";
	return {
		modelOption: match,
		thoughtLevel: requested.groups.effort,
		speed,
	};
}
