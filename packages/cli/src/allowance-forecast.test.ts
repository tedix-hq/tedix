import { describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	creditUseWithHeadroom,
	recordCreditUseWithHeadroom,
} from "./allowance-credit-use";
import { planForecast, routeAllowance } from "./allowance-forecast";
import {
	forecastWindows,
	windowAppliesToModel,
} from "./allowance-window-forecast";
import type { BudgetSnapshot } from "./scheduler-budget";
import { routingPolicyForOwner, weeklyPace } from "./scheduler-pacing";
import { startupCreditKey } from "./scheduler-startup-credits";
import { defaultRoutingPolicy } from "./lane-routing-defaults";

const HOUR = 3_600_000;
const now = Date.parse("2026-12-17T00:00:00Z");
const policy = {
	signalMaxAgeMs: 300_000,
	nearLimitPercentByExecutor: { claudeAgent: 3 },
	paceReservePercent: { claudeAgent: 3 },
};

/** A plan reading now, `days` before reset, with a reading `hoursAgo` earlier for the recent burn. */
function reading(
	usedPercent: number,
	days: number,
	earlier?: { usedPercent: number; hoursAgo: number },
	extra: BudgetSnapshot["windows"] = [],
	observedAt = now,
): BudgetSnapshot {
	const resetAt = now + days * 24 * HOUR;
	const weekly = (used: number) => ({
		name: "Weekly",
		usedPercent: used,
		resetAt,
		durationMinutes: 10_080,
	});
	return {
		observedAt,
		source: "native",
		plan: "Claude Ultra",
		windows: [weekly(usedPercent), ...extra],
		...(earlier && {
			previousUsage: {
				observedAt: observedAt - earlier.hoursAgo * HOUR,
				source: "native",
				plan: "Claude Ultra",
				// The provider reports the same reset a few hundred ms apart.
				windows: [{ ...weekly(earlier.usedPercent), resetAt: resetAt - 400 }],
			},
		}),
	};
}

const weekly = (budget: BudgetSnapshot) =>
	forecastWindows(policy, "claudeAgent", budget, now, "t3")[0]!;

it("uses separate startup-credit keys for Azure and Bedrock on the same host", () => {
	expect(startupCreditKey("t3", "opencode/azure/gpt-6.2-sol")).toBe(
		"t3/opencode/azure",
	);
	expect(
		startupCreditKey(
			"t3",
			"opencode/amazon-bedrock/us.anthropic.claude-opus-5-5",
		),
	).toBe("t3/opencode/amazon-bedrock");
	expect(startupCreditKey("opencode", "azure/gpt-6.2-sol")).toBe(
		"opencode/azure",
	);
	expect(startupCreditKey("t3", "codex/gpt-6.2-sol")).toBe("t3/codex");
	expect(startupCreditKey("t3", "legacy-model")).toBeUndefined();
});

describe("subscription allowance forecast", () => {
	it("forecasts Codex weekly allowance even when the interactive reserve is zero", () => {
		const noReserve = { ...policy, paceReservePercent: { codex: 0 } };
		for (const executor of ["codex", "t3"]) {
			for (const [used, state] of [
				[5, "within_pace"],
				[75, "ahead_of_pace"],
			] as const) {
				expect(
					routeAllowance(
						noReserve,
						"codex",
						reading(used, 4),
						now,
						executor,
						"gpt-6.2-sol",
						undefined,
						undefined,
					),
				).toMatchObject({ state, windows: [{ window: "Weekly", state }] });
			}
		}
	});
	it("leaves explicitly unpaced plans out of the forecast", () => {
		const off = { ...policy, paceReservePercent: { claudeAgent: 0 } };
		expect(
			routeAllowance(
				off,
				"claudeAgent",
				reading(75, 4),
				now,
				"t3",
				undefined,
				undefined,
				undefined,
			),
		).toBeUndefined();
	});
	it("keeps the inherited reserve when an owner asks for less, and respects a tenant opt-out", () => {
		const base = {
			...defaultRoutingPolicy,
			paceReservePercentByOwner: { user: { codex: 5 } },
		};
		expect(routingPolicyForOwner(base, "user").paceReservePercent?.codex).toBe(
			15,
		);
		expect(
			routingPolicyForOwner(
				{ ...base, paceReservePercent: { codex: 0 } },
				"user",
			).paceReservePercent?.codex,
		).toBe(5);
		expect(
			routingPolicyForOwner(
				{ ...base, paceReservePercent: { codex: 0 } },
				"other",
			).paceReservePercent?.codex,
		).toBe(0);
	});

	it("keeps a configured reserve at reset even when recent interactive use is low", () => {
		const tenantPolicy = {
			...defaultRoutingPolicy,
			...policy,
			paceReservePercent: { claudeAgent: 25 },
			paceReservePercentByOwner: {
				"owner-a": { claudeAgent: 35 },
				"owner-b": { claudeAgent: 10 },
			},
		};
		const ownerPolicy = routingPolicyForOwner(tenantPolicy, "owner-a");
		expect(
			routingPolicyForOwner(tenantPolicy, "owner-b").paceReservePercent,
		).toEqual({ claudeAgent: 25 });
		expect(routingPolicyForOwner(tenantPolicy, null)).toBe(tenantPolicy);
		const budget = {
			...reading(63, 0.5),
			subscriptionUse: { asOf: now, interactivePercent: 2, runnerPercent: 61 },
		};
		expect(
			forecastWindows(ownerPolicy, "claudeAgent", budget, now)[0],
		).toMatchObject({ reservePercent: 35, todaySharePercent: 2 });
		expect(
			weeklyPace(ownerPolicy, "claudeAgent", budget, now, "t3", [
				{ percent: 3 },
			]),
		).toMatchObject({ reservePercent: 35, floorReached: true });
	});

	it("carries a quiet day's unused allowance forward", () => {
		// Same demand, 1 point per hour over the last 6 hours, three days before reset.
		const busy = weekly(reading(70, 3, { usedPercent: 64, hoursAgo: 6 }));
		const afterQuietDay = weekly(
			reading(40, 3, { usedPercent: 34, hoursAgo: 6 }),
		);
		expect(busy.state).toBe("ahead_of_pace");
		expect(busy.daysShort).toBeGreaterThan(0);
		expect(afterQuietDay.state).toBe("within_pace");
		expect(afterQuietDay.todaySharePercent).toBeGreaterThan(
			busy.todaySharePercent,
		);
	});

	it("puts a spike ahead of pace without spending later days' share", () => {
		const spike = weekly(reading(50, 4, { usedPercent: 38, hoursAgo: 2 }));
		expect(spike.state).toBe("ahead_of_pace");
		expect(spike.burnBasis).toBe("blended");
		// Credits took the overflow; a calmer reading the next day still has a share each day.
		const later = weekly(reading(52, 3, { usedPercent: 51, hoursAgo: 3 }));
		expect(later.state).toBe("within_pace");
		expect(later.daysShort).toBe(0);
		expect(later.todaySharePercent).toBeGreaterThan(10);
		expect(later.projectedLeftAtResetPercent).toBeGreaterThan(3);
	});

	it("marks allowance that would expire near reset", () => {
		const expiring = weekly(reading(60, 0.5, { usedPercent: 59, hoursAgo: 4 }));
		expect(expiring.state).toBe("expiring");
		expect(expiring.projectedLeftAtResetPercent).toBeGreaterThan(30);
	});

	it("never counts a stale or missing reading as spare allowance", () => {
		const stale = reading(10, 4, undefined, [], now - 2 * HOUR);
		expect(planForecast(policy, "claudeAgent", stale, now).state).toBe("stale");
		expect(
			routeAllowance(
				policy,
				"claudeAgent",
				stale,
				now,
				"t3",
				"claude-opus-5-5",
				undefined,
				undefined,
			)?.summary,
		).toContain("does not count as spare allowance");
		expect(planForecast(policy, "claudeAgent", undefined, now).state).toBe(
			"missing",
		);
		expect(
			planForecast(
				policy,
				"claudeAgent",
				{ ...reading(10, 4), source: "error" },
				now,
			).state,
		).toBe("stale");
	});

	it("applies a model's own window only to that model, and the shared window to every model", () => {
		expect(windowAppliesToModel("Weekly · Fable", "claude-fable-5-2")).toBe(
			true,
		);
		expect(windowAppliesToModel("Weekly · Fable", "claude-opus-5-5")).toBe(
			false,
		);
		expect(windowAppliesToModel("Weekly", "claude-fable-5-2")).toBe(true);
		const budget = reading(40, 3, { usedPercent: 39, hoursAgo: 3 }, [
			{
				name: "Weekly · Fable",
				usedPercent: 90,
				resetAt: now + 3 * 24 * HOUR,
				durationMinutes: 10_080,
			},
		]);
		const allowance = (model: string) =>
			routeAllowance(
				policy,
				"claudeAgent",
				budget,
				now,
				"t3",
				model,
				undefined,
				undefined,
			);
		expect(allowance("claude-opus-5-5")?.state).toBe("within_pace");
		const fable = allowance("claude-fable-5-2");
		expect(fable?.windows.map(({ window }) => window)).toEqual([
			"Weekly",
			"Weekly · Fable",
		]);
		expect(fable?.state).toBe("ahead_of_pace");
	});

	it("admits a run only while plan burn plus a measured Attempt fits today's share", () => {
		const budget = reading(52, 3, { usedPercent: 51, hoursAgo: 3 });
		const forecast = (samples: { window?: string; percent: number }[]) =>
			forecastWindows(
				policy,
				"claudeAgent",
				budget,
				now,
				"t3",
				undefined,
				samples,
			)[0]!;
		const light = forecast([{ percent: 3 }, { window: "Weekly", percent: 2 }]);
		expect(light.state).toBe("within_pace");
		expect(light.attemptPercent).toBe(2.5);
		const heavy = forecast([{ window: "Weekly", percent: 6 }]);
		expect(heavy.forecastTodayPercent! + 6).toBeGreaterThan(
			heavy.todaySharePercent,
		);
		expect(heavy.state).toBe("ahead_of_pace");
		// Another window's samples say nothing about this one.
		expect(forecast([{ window: "Weekly · Fable", percent: 30 }]).state).toBe(
			"within_pace",
		);
	});
});

describe("credit use while subscription headroom was available", () => {
	it("drops future-dated rows from the state file when recording", () => {
		const directory = mkdtempSync(join(tmpdir(), "credit-use-"));
		try {
			const pick = { windows: ["claudeAgent Weekly"], costUsd: 1.2 };
			recordCreditUseWithHeadroom(directory, now - HOUR, pick);
			recordCreditUseWithHeadroom(directory, now + HOUR, pick);
			recordCreditUseWithHeadroom(directory, now, pick);

			const state = readFileSync(
				join(directory, "credit-headroom.state"),
				"utf8",
			);
			expect(JSON.parse(state)).toEqual([
				{ at: now - HOUR, ...pick },
				{ at: now, ...pick },
			]);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it("keeps picks where only a weaker route had headroom apart from avoidable spend", () => {
		const directory = mkdtempSync(join(tmpdir(), "credit-use-"));
		try {
			recordCreditUseWithHeadroom(directory, now - HOUR, {
				windows: ["claudeAgent Weekly"],
				costUsd: 1.2,
			});
			recordCreditUseWithHeadroom(directory, now, {
				windows: [],
				belowMargin: ["claudeAgent Weekly"],
				costUsd: 4,
			});
			const use = creditUseWithHeadroom(directory, now);
			expect(use).toMatchObject({
				picks: 1,
				estimatedCostUsd: 1.2,
				belowMarginPicks: 1,
				belowMarginCostUsd: 4,
			});
			expect(use.byWindow["claudeAgent Weekly"]).toEqual({
				picks: 1,
				estimatedCostUsd: 1.2,
				belowMarginPicks: 1,
				belowMarginCostUsd: 4,
			});
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});
});
