import {
	type DispatcherHealthReport,
	DispatcherHealthReportSchema,
} from "@tedix/api-contract/schemas/dispatcher-health";
import {
	organizationRunnerPolicySchema,
	platformRunnerPolicy,
} from "@tedix/api-contract/schemas/runner-policy";
import { describe, expect, it } from "vite-plus/test";
import {
	addWorkModelPin,
	diffRunnerPolicies,
	moveTierFallbackRoute,
	readTierFallbackRoutes,
	readTierProviderCell,
	removeWorkModelPin,
	resolveProviderSummaries,
	toggleDirectRunner,
	updateClefDecisionSettings,
	updateOrganizationSupervisionSettings,
	updateTierProviderCell,
} from "./runner-policy";

describe("runner-policy helpers", () => {
	it("names pinned, updated and unpinned Work in policy diffs", () => {
		const workItemId = "1ed5e688-86bc-471e-88a0-c904e2192515";
		const pin = {
			workItemId,
			executor: "codex",
			model: "gpt-6.1-sol",
		} as const;
		const pinned = addWorkModelPin(platformRunnerPolicy, pin);
		const updated = addWorkModelPin(pinned, { ...pin, model: "gpt-6.2-sol" });
		const titles = new Map([[workItemId, "Fix mobile search"]]);

		expect(diffRunnerPolicies(platformRunnerPolicy, pinned, titles)).toContain(
			"Pinned Fix mobile search to Codex (gpt-6.1-sol)",
		);
		expect(diffRunnerPolicies(pinned, updated, titles)).toContain(
			"Fix mobile search pin on Codex: gpt-6.1-sol → gpt-6.2-sol",
		);
		expect(diffRunnerPolicies(updated, platformRunnerPolicy)).toContain(
			"Unpinned Unknown Work Item from Codex",
		);
	});

	it("applies the 2 Dec changes (OpenCode on Azure, Codex mechanical on 6.1 Terra, unpin items) as a valid policy", () => {
		const pinnedId = "1ed5e688-86bc-471e-88a0-c904e2192515";
		let policy = addWorkModelPin(platformRunnerPolicy, {
			workItemId: pinnedId,
			executor: "codex",
			model: "gpt-6.1-sol",
		});

		// 1. OpenCode on Azure models across tiers
		policy = updateTierProviderCell(policy, "opencode", "mechanical", {
			modelSlug: "azure/gpt-6-luna",
			effort: null,
			context: "Azure startup credits",
		});
		policy = updateTierProviderCell(policy, "opencode", "general", {
			modelSlug: "azure/gpt-6.2-sol",
			effort: null,
			context: "Azure startup credits",
		});
		policy = updateTierProviderCell(policy, "opencode", "hard", {
			modelSlug: "azure/gpt-6.2-astra",
			effort: null,
			context: "Azure startup credits",
		});

		// 2. Codex mechanical on 6.1 Terra (medium)
		policy = updateTierProviderCell(policy, "codex", "mechanical", {
			modelSlug: "gpt-6.1-terra",
			effort: "medium",
			context: "ChatGPT Pro plan (weekly allowance)",
		});

		// 3. Unpin the Work item
		policy = removeWorkModelPin(policy, pinnedId, "codex");

		expect(organizationRunnerPolicySchema.safeParse(policy).success).toBe(true);
		expect(policy.routing.opencodeModel).toBe("azure/gpt-6-luna");
		expect(readTierProviderCell(policy, "opencode", "general")).toMatchObject({
			enabled: true,
			modelSlug: "azure/gpt-6.2-sol",
			context: "Azure startup credits",
		});
		expect(readTierProviderCell(policy, "codex", "mechanical")).toMatchObject({
			enabled: true,
			modelSlug: "gpt-6.1-terra",
			effort: "medium",
		});
		expect(policy.routing.workModels).toEqual([]);

		const diff = diffRunnerPolicies(platformRunnerPolicy, policy);
		expect(diff).toEqual(
			expect.arrayContaining([
				"Codex · mechanical: gpt-6.2-sol (low) → gpt-6.1-terra (medium)",
				"OpenCode · mechanical: enabled with azure/gpt-6-luna",
				"OpenCode · general: enabled with azure/gpt-6.2-sol",
				"OpenCode · hard: enabled with azure/gpt-6.2-astra",
			]),
		);
	});

	it("turns a provider tier off without breaking schema validation", () => {
		let policy = updateTierProviderCell(
			platformRunnerPolicy,
			"codex",
			"mechanical",
			{ modelSlug: "gpt-6.1-terra", effort: "medium" },
		);
		policy = updateTierProviderCell(policy, "codex", "mechanical", null);

		expect(organizationRunnerPolicySchema.safeParse(policy).success).toBe(true);
		expect(readTierProviderCell(policy, "codex", "mechanical").enabled).toBe(
			false,
		);
	});

	it("updates Clef decision settings, direct runners, and fallback order", () => {
		let policy = updateClefDecisionSettings(platformRunnerPolicy, {
			decide: "clef",
			explorationShare: 0.3,
		});
		policy = toggleDirectRunner(policy, "tedi", false);

		const beforeRoutes = readTierFallbackRoutes(policy, "general");
		expect(beforeRoutes.length).toBeGreaterThanOrEqual(2);
		policy = moveTierFallbackRoute(
			policy,
			"general",
			beforeRoutes[1]!.index,
			beforeRoutes[0]!.index,
		);
		const afterRoutes = readTierFallbackRoutes(policy, "general");
		expect(afterRoutes[0]!.label).toBe(beforeRoutes[1]!.label);

		const diff = diffRunnerPolicies(platformRunnerPolicy, policy);
		expect(diff).toEqual(
			expect.arrayContaining([
				"Decision mode: Rules only → Clef",
				"Exploration share: 0% → 30%",
				"Disabled runner: Tedi",
			]),
		);
	});

	it("keeps hosted telemetry alongside a newer direct subscription estimate", () => {
		const now = Date.parse("2026-12-02T20:00:00.000Z");
		const report: DispatcherHealthReport = {
			reporterId: "mac-1",
			machineName: "Hosted Mac",
			executor: "any-local",
			lane: "primary",
			running: true,
			observedAt: "2026-12-02T19:59:30.000Z",
			reportedAt: "2026-12-02T19:59:30.000Z",
			lastAdmissionAt: null,
			topReason: null,
			ageSeconds: 30,
			staleAfterSeconds: 300,
			stale: false,
			duty: {
				id: "primary",
				kind: "service",
				state: "running",
				observedAt: "2026-12-02T19:59:30.000Z",
				lastRunAt: null,
				lastExitAt: null,
				lastExitCode: null,
				lastExecutor: "thread-host",
				restartsLastHour: 0,
				retryAt: null,
				lastProblem: null,
				providers: [
					{
						id: "codex",
						name: "Codex",
						connected: true,
						status: "ready",
						allowanceLeftPercent: 64,
						resetsAt: "2026-12-05T00:00:00.000Z",
						backoffUntil: null,
						backoffKind: null,
						pace: null,
						models: [{ id: "gpt-6.1-terra", label: "GPT-6.1 Terra" }],
					},
					{
						id: "acpRegistry_devin",
						name: "Devin",
						connected: true,
						status: "ready",
						allowanceLeftPercent: 0,
						resetsAt: "2026-12-07T00:00:00.000Z",
						backoffUntil: "2026-12-03T00:00:00.000Z",
						backoffKind: "budget",
						models: [{ id: "adaptive", label: "Adaptive" }],
					},
				],
			},
		};
		const direct = DispatcherHealthReportSchema.parse({
			...report,
			reporterId: "mac-2",
			machineName: "Direct Mac",
			executor: "codex",
			observedAt: "2026-12-02T19:59:45.000Z",
			duty: {
				...report.duty,
				providers: [
					{
						id: "codex",
						name: "Codex",
						connected: true,
						allowanceLeftPercent: null,
						resetsAt: null,
						pace: null,
						subscriptionUse: { interactivePercent: 12, runnerPercent: 28 },
					},
				],
			},
		});

		const summaries = resolveProviderSummaries(
			platformRunnerPolicy,
			[DispatcherHealthReportSchema.parse(report), direct],
			now,
		);
		const codex = summaries.find((p) => p.id === "codex");
		const devin = summaries.find((p) => p.id === "acpRegistry_devin");
		expect(codex).toMatchObject({
			connected: true,
			statusLabel: "Connected",
			statusSource: "Direct Mac (Codex)",
			allowanceLeftPercent: 64,
			resetsAt: "2026-12-05T00:00:00.000Z",
			backoffUntil: null,
			pace: null,
			subscriptionUse: { interactivePercent: 12, runnerPercent: 28 },
			subscriptionUseSource: "Direct Mac (Codex)",
			allowanceSource: "Hosted Mac (Any local runner)",
			liveModelsSource: "Hosted Mac (Any local runner)",
			liveModelCount: 1,
		});
		expect(codex?.liveModels).toContainEqual({
			id: "gpt-6.1-terra",
			label: "GPT-6.1 Terra",
		});
		expect(devin).toMatchObject({
			connected: true,
			allowanceLeftPercent: 0,
			backoffUntil: "2026-12-03T00:00:00.000Z",
			backoffKind: "budget",
			backoffSource: "Hosted Mac (Any local runner)",
		});
	});

	it("updates and diffs shared machine supervision settings and OpenCode setup", () => {
		const updated = updateOrganizationSupervisionSettings(
			platformRunnerPolicy,
			{
				coordinated: true,
				rules: "team-supervision-rules",
			},
		);
		expect(updated.coordinated).toBe(true);
		expect(updated.rules).toBe("team-supervision-rules");
		expect(diffRunnerPolicies(platformRunnerPolicy, updated)).toEqual([
			"Coordinated supervision across connected Macs: off → on",
			"Supervision rules skill: none → team-supervision-rules",
		]);

		const cleared = updateOrganizationSupervisionSettings(updated, {
			rules: "   ",
		});
		expect(cleared.rules).toBeUndefined();
		expect(diffRunnerPolicies(updated, cleared)).toEqual([
			"Cleared supervision rules skill (was team-supervision-rules)",
		]);
	});
});
