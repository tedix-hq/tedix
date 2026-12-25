import type { SupervisorDutyHealth } from "../schemas/dispatcher-health";

/** A runner's reason in words, without the share of a plan it quotes. */
export function withoutAllowancePercentages(text: string): string {
	return text.replace(/\d+(?:\.\d+)?\s?%/g, "…%");
}

/** The same for every reason a lane reports; its text reaches every Work reader. */
export function withoutAllowanceText(
	duty: SupervisorDutyHealth,
): SupervisorDutyHealth {
	const { dispatcherHoldReason, lastProblem, skips } = duty;
	return {
		...duty,
		lastProblem: lastProblem && withoutAllowancePercentages(lastProblem),
		...(dispatcherHoldReason && {
			dispatcherHoldReason: withoutAllowancePercentages(dispatcherHoldReason),
		}),
		...(skips && {
			skips: {
				...skips,
				entries: skips.entries.map((entry) => ({
					...entry,
					reason: withoutAllowancePercentages(entry.reason),
				})),
			},
		}),
	};
}

/**
 * A runner report without the readings of Usage > Limits: how much of a plan
 * is used or left, its pace and forecast, and when it resets. Connection,
 * pause and model details stay.
 */
export function withoutPlanAllowances(
	duty: SupervisorDutyHealth,
): SupervisorDutyHealth {
	const {
		planUsage: _planUsage,
		allowanceForecast: _forecast,
		creditUseWithHeadroom: _creditUse,
		...rest
	} = duty;
	return {
		...rest,
		...(rest.providers && {
			providers: rest.providers.map(
				({
					planUsage: _providerUsage,
					allowanceLeftPercent: _left,
					resetsAt: _resetsAt,
					subscriptionUse: _use,
					pace: _pace,
					...provider
				}) => provider,
			),
		}),
	};
}
