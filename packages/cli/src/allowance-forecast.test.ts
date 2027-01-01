import { describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	creditUseWithHeadroom,
	recordCreditUseWithHeadroom,
} from "./allowance-credit-use";
import { readWorkUsageHold } from "@tedix/api-contract/utils/work-usage-hold";
import { planForecast, routeAllowance } from "./allowance-forecast";
import { forecastWindows } from "./allowance-window-forecast";
import type { BudgetSnapshot } from "./scheduler-budget";
import {
	paceHold,
	routingPolicyForOwner,
	weeklyPace,
} from "./scheduler-pacing";
import { startupCreditKey } from "./scheduler-startup-credits";
import { defaultPaceReservePercent } from "@tedix/api-contract/utils/weekly-pacing";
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
		for (const [executor, used, state] of [
			["codex", 5, "within_pace"],
			["t3", 75, "ahead_of_pace"],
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
				)?.state,
			).toBe(state);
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
			defaultPaceReservePercent.codex,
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

	it("tapers a configured reserve to the near-limit floor unless the taper is off", () => {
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
		const at = (hours: number, used: number, rules = ownerPolicy) =>
			weeklyPace(rules, "claudeAgent", reading(used, hours / 24), now);
		expect(at(48, 40)?.reservePercent).toBe(35);
		// Halfway through the taper, then almost at the reset.
		expect(at(15, 80)).toMatchObject({ reservePercent: 19, ahead: false });
		expect(at(1, 95)).toMatchObject({ ahead: false, floorReached: false });
		expect(at(1, 97)?.floorReached).toBe(true);
		expect(at(1, 70, { ...ownerPolicy, paceTaperHours: 0 })).toMatchObject({
			reservePercent: 35,
			ahead: true,
		});
	});

	it("keeps a plan under its line open through a burst and says when a held one opens", () => {
		const rules = {
			signalMaxAgeMs: 300_000,
			nearLimitPercent: 10,
			paceReservePercent: { claudeAgent: 15 },
		};
		const pace = (budget: BudgetSnapshot) =>
			weeklyPace(rules, "claudeAgent", budget, now);
		// 25 Dec 2026, 18:52 UTC: refused for hours at 26% while the line allowed 66%.
		const burst = reading(26, 57 / 24, { usedPercent: 22, hoursAgo: 3 });
		burst.previousUsage!.windows = [{ ...burst.windows![0]!, usedPercent: 22 }];
		expect(pace(burst)).toMatchObject({ forecastAhead: true, ahead: false });
		expect(paceHold(pace(burst))).toBeUndefined();
		const held = pace(reading(60, 4));
		expect(held?.ahead).toBe(true);
		// The line gains 85 points in 168 hours, so 13.6 points take about 27 hours.
		expect((held!.opensAt! - now) / HOUR).toBeCloseTo(26.8, 0);
		expect(paceHold(held)).toContain("Work waits for the line to rise");
		// Chats read the reason and the time out of this note.
		expect(
			readWorkUsageHold(
				`Waiting for available usage. codex is ${paceHold(held)}. Tedix will check again automatically.`,
				new Date(0).toISOString(),
			),
		).toMatchObject({
			explanation: expect.stringMatching(/^Codex has used/),
			retryAt: expect.any(String),
		});
	});

	it("raises the pace only before the end time and keeps reserves and floors protected", () => {
		const end = now + HOUR;
		const baseline = {
			...defaultRoutingPolicy,
			nearLimitPercent: 7,
			paceLeadPercent: 5,
			paceReservePercent: { claudeAgent: 25 },
			paceReservePercentByOwner: { owner: { claudeAgent: 35 } },
		};
		const rules = routingPolicyForOwner(
			{
				...baseline,
				temporaryPaceLead: {
					extraPercent: 20,
					endsAt: new Date(end).toISOString(),
				},
			},
			"owner",
		);
		const ownerBaseline = routingPolicyForOwner(baseline, "owner");
		const budget = reading(50, 3.5);
		const pace = (at: number, policy = rules) =>
			weeklyPace(policy, "claudeAgent", budget, at);
		expect(pace(now, ownerBaseline)).toMatchObject({
			allowedPercent: 37.5,
			ahead: true,
		});
		expect(pace(end - 1)).toMatchObject({
			allowedPercent: 57.9,
			reservePercent: 35,
			ahead: false,
		});
		expect(pace(end)).toEqual(pace(end, ownerBaseline));
		const only = (plan: string) =>
			pace(now, {
				...rules,
				temporaryPaceLead: { ...rules.temporaryPaceLead!, plans: [plan] },
			});
		expect(only("claudeAgent")).toEqual(pace(now));
		expect(only("codex")).toEqual(pace(now, ownerBaseline));
		expect(pace(end + 1)).toMatchObject({ reservePercent: 35, ahead: true });
		const windows = (at: number) =>
			forecastWindows(rules, "claudeAgent", budget, at)[0];
		expect(windows(now)?.state).toBe("within_pace");
		expect(windows(end)?.state).toBe("ahead_of_pace");
		expect(
			weeklyPace(rules, "claudeAgent", reading(94, 1 / 24), now),
		).toMatchObject({
			allowedPercent: 92.1,
			reservePercent: 7.9,
			floorReached: true,
		});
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

	it("reports a spike without marking it ahead of pace", () => {
		const spike = weekly(reading(50, 4, { usedPercent: 38, hoursAgo: 2 }));
		expect(spike.state).toBe("within_pace");
		expect(spike.daysShort).toBeGreaterThan(0);
		expect(spike.burnBasis).toBe("blended");
	});

	it("marks allowance that would expire near reset", () => {
		const expiring = weekly(reading(60, 0.5, { usedPercent: 59, hoursAgo: 4 }));
		expect(expiring.state).toBe("expiring");
		expect(expiring.projectedLeftAtResetPercent).toBeGreaterThan(30);
	});

	it("never counts a stale or missing reading as spare allowance", () => {
		const stale = reading(10, 4, undefined, [], now - 2 * HOUR);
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
			)?.state,
		).toBe("stale");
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

	it("reports a measured Attempt without holding a plan under its line", () => {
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
		// Another window's samples say nothing about this one.
		expect(
			forecast([
				{ percent: 27 },
				{ window: "Weekly", percent: 23 },
				{ window: "Weekly · Fable", percent: 90 },
			]),
		).toMatchObject({ state: "within_pace", attemptPercent: 25 });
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
