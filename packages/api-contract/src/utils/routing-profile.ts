import type {
	RoutingProfile,
	RoutingProfilePatch,
} from "../schemas/routing-profile";

export const DEFAULT_ROUTING_PROFILE: RoutingProfile = {
	successBars: {
		adaptive: { routine: 0.7, important: 0.85, critical: 0.9 },
		quality: { routine: 0.8, important: 0.9, critical: 0.95 },
		// Economy also applies the organization's existing minimum.
		economy: { routine: 0, important: 0.85, critical: 0.9 },
	},
	successValuesUsd: { routine: 2, important: 20, critical: 100 },
	modeFactors: { adaptive: 1, quality: 3, economy: 0.5 },
	priorityImportance: {
		low: "routine",
		normal: "routine",
		high: "important",
		urgent: "critical",
	},
	riskImportance: {
		low: "routine",
		medium: "routine",
		high: "important",
		critical: "critical",
	},
	ownerQuestionUsd: 0,
};

export function applyRoutingProfilePatch(
	profile: RoutingProfile,
	patch: RoutingProfilePatch,
): RoutingProfile {
	return {
		successBars: {
			adaptive: {
				...profile.successBars.adaptive,
				...patch.successBars?.adaptive,
			},
			quality: {
				...profile.successBars.quality,
				...patch.successBars?.quality,
			},
			economy: {
				...profile.successBars.economy,
				...patch.successBars?.economy,
			},
		},
		successValuesUsd: {
			...profile.successValuesUsd,
			...patch.successValuesUsd,
		},
		modeFactors: { ...profile.modeFactors, ...patch.modeFactors },
		priorityImportance: {
			...profile.priorityImportance,
			...patch.priorityImportance,
		},
		riskImportance: { ...profile.riskImportance, ...patch.riskImportance },
		ownerQuestionUsd: patch.ownerQuestionUsd ?? profile.ownerQuestionUsd,
	};
}

export function applyRoutingFeedback(
	profile: RoutingProfile,
	barPoints: number,
	successValuePercent: number,
	economyFloor: number,
): RoutingProfile {
	if (!barPoints && !successValuePercent) return profile;
	const adjustBar = (value: number, floor: number) =>
		Math.min(1, Math.max(value, floor) + Math.min(10, barPoints) / 100);
	const adjustValue = (value: number) =>
		Math.min(
			100_000,
			(value * (100 + Math.min(50, successValuePercent))) / 100,
		);
	const { adaptive, quality, economy } = profile.successBars;
	return {
		...profile,
		successBars: {
			adaptive: {
				routine: adjustBar(adaptive.routine, 0),
				important: adjustBar(adaptive.important, 0),
				critical: adjustBar(adaptive.critical, 0),
			},
			quality: {
				routine: adjustBar(quality.routine, 0),
				important: adjustBar(quality.important, 0),
				critical: adjustBar(quality.critical, 0),
			},
			economy: {
				routine: adjustBar(economy.routine, economyFloor),
				important: adjustBar(economy.important, economyFloor),
				critical: adjustBar(economy.critical, economyFloor),
			},
		},
		successValuesUsd: {
			routine: adjustValue(profile.successValuesUsd.routine),
			important: adjustValue(profile.successValuesUsd.important),
			critical: adjustValue(profile.successValuesUsd.critical),
		},
	};
}
