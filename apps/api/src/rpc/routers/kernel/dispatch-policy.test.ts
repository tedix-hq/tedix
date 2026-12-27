import { describe, expect, it } from "vite-plus/test";
import {
	approvalHeldDelegationIntent,
	classifyWorkstationDispatch,
	parseDispatchPolicyLayer,
	resolveEarnedDelegationEnforcement,
	resolveLayeredDispatchPolicy,
} from "./dispatch-policy";

/**
 * The legacy default requires every low-risk condition. Explicit organization
 * standing consent permits classified LOW/MEDIUM work while retaining critical
 * boundaries and feedback that tightens a class.
 */

const LOW_RISK_BASE = {
	explicitHumanDelegation: true,
	hasActingUser: true,
	runtimeRunning: true as boolean | null,
	routeRisk: null as "low" | "medium" | "high" | null,
};

describe("classifyWorkstationDispatch", () => {
	it.each([
		["the fully-low-risk case", {}],
		[
			"a warm isolate workstation",
			{ runtimeRunning: null, isolateWorkstationWarm: true },
		],
	])("auto-dispatches %s", (_label, overrides) => {
		const d = classifyWorkstationDispatch({ ...LOW_RISK_BASE, ...overrides });
		expect(d).toMatchObject({ risk: "low", autoDispatch: true });
		expect(d.reasons.length).toBeGreaterThan(0);
	});

	it.each([
		[{ explicitHumanDelegation: false }, "kernel-initiated"],
		[{ hasActingUser: false }, "no authenticated human identity"],
		[{ runtimeRunning: false }, "spawn/wake"],
		[{ runtimeRunning: null, isolateWorkstationWarm: false }, "spawn/wake"],
		[{ runtimeRunning: null, isolateWorkstationWarm: null }, "unknown"],
		[{ routeRisk: "high" as const }, "high risk"],
	])("requires approval for %j", (overrides, reason) => {
		const d = classifyWorkstationDispatch({ ...LOW_RISK_BASE, ...overrides });
		expect(d).toMatchObject({ risk: "high", autoDispatch: false });
		expect(d.reasons.join(" ")).toContain(reason);
	});
});

/**
 * Layered dispatch policy precedence (session → tedi → org). DENY short-circuits
 * and fail-closed; an absent layer yields no opinion (defer).
 */
describe("resolveLayeredDispatchPolicy", () => {
	it("defers when no layer expresses an opinion", () => {
		expect(
			resolveLayeredDispatchPolicy({ session: null, tedi: null, org: null }),
		).toEqual({
			effect: "defer",
			layer: null,
			reason: "no layered dispatch policy opinion",
		});
	});

	it.each(["session", "tedi", "org"] as const)(
		"a single DENY at the %s layer wins",
		(layer) => {
			expect(
				resolveLayeredDispatchPolicy({ [layer]: { effect: "deny" } }),
			).toMatchObject({ effect: "deny", layer });
		},
	);

	it("DENY short-circuits over a higher-precedence ALLOW (fail-closed)", () => {
		expect(
			resolveLayeredDispatchPolicy({
				session: { effect: "allow" },
				org: { effect: "deny" },
			}),
		).toMatchObject({ effect: "deny", layer: "org" });
	});

	it("surfaces the highest-precedence deny when multiple layers deny", () => {
		expect(
			resolveLayeredDispatchPolicy({
				session: { effect: "deny", reason: "thread muted" },
				org: { effect: "deny", reason: "org locked" },
			}),
		).toMatchObject({ layer: "session", reason: "thread muted" });
	});

	it("the highest-precedence ALLOW governs when no layer denies", () => {
		expect(
			resolveLayeredDispatchPolicy({
				session: { effect: "allow" },
				org: { effect: "allow" },
			}),
		).toMatchObject({ effect: "allow", layer: "session" });
	});
});

describe("parseDispatchPolicyLayer", () => {
	it.each([
		null,
		"deny",
		[],
		{},
		{ unrelated: true },
		{ delegationApprover: { type: "user", id: "user-1" } },
		{ delegationApprover: { type: "tedi", id: "  " } },
		{ delegationApprover: { type: "tedi", id: 7 } },
		{ delegationApprover: "tedi-cto" },
		{ delegationApprover: [{ type: "tedi", id: "tedi-cto" }] },
		{ earnedDelegation: { mode: "enforce", activityIds: [] } },
		{
			earnedDelegation: {
				mode: "enforce",
				activityIds: ["activity-1"],
				tediIds: "all",
			},
		},
	])("returns no opinion for %j (fail-closed → defer)", (raw) => {
		expect(parseDispatchPolicyLayer(raw)).toBeNull();
	});

	it.each([
		[{ dispatch: "allow" }, "allow"],
		[{ dispatch: "deny" }, "deny"],
		[{ autoDispatch: true }, "allow"],
		[{ autoDispatch: false }, "deny"],
		[{ requiresApproval: true }, "deny"],
		[{ requiresApproval: false }, "allow"],
	])("maps %j to %s", (raw, effect) => {
		expect(parseDispatchPolicyLayer(raw)).toEqual({ effect });
	});

	it("parses an exact earned-delegation rollout without changing dispatch policy", () => {
		expect(
			parseDispatchPolicyLayer({
				earnedDelegation: {
					mode: "enforce",
					activityIds: [" activity-1 ", "activity-1"],
					tediIds: ["tedi-cmo"],
					environments: ["production"],
				},
			}),
		).toEqual({
			earnedDelegation: {
				mode: "enforce",
				activityIds: ["activity-1"],
				tediIds: ["tedi-cmo"],
				environments: ["production"],
			},
		});
	});
});

describe("resolveEarnedDelegationEnforcement", () => {
	const policy = {
		mode: "enforce" as const,
		activityIds: ["activity-1"],
		tediIds: ["tedi-cmo"],
		environments: ["production"],
	};
	const named = {
		policy,
		activityId: "activity-1",
		tediId: "tedi-cmo",
		environment: "production",
	};

	it.each([
		[{}, "enforce"],
		[{ activityId: null }, "enforce"],
		[{ activityId: "other" }, "enforce"],
		[{ policy: { ...policy, mode: "shadow" as const } }, "shadow"],
		[{ tediId: "other" }, "shadow"],
		[{ environment: "staging" }, "shadow"],
		[{ policy: null }, "shadow"],
	])(
		"enrolls a named tedi fail-closed within its environment: %j → %s",
		(input, expected) => {
			expect(resolveEarnedDelegationEnforcement({ ...named, ...input })).toBe(
				expected,
			);
		},
	);

	it.each([
		["activity-1", "enforce"],
		["other", "shadow"],
		[null, "shadow"],
	] as const)(
		"activity-only scoping requires an exact activity: %s → %s",
		(activityId, expected) => {
			expect(
				resolveEarnedDelegationEnforcement({
					policy: { ...policy, tediIds: [], environments: [] },
					activityId,
					tediId: "any-tedi",
					environment: "canary",
				}),
			).toBe(expected);
		},
	);
});

describe("autonomous workstation fail-closed inputs", () => {
	const base = {
		...LOW_RISK_BASE,
		content: "Research a paper",
		routeRisk: "medium" as const,
		autonomy: { version: 1 as const, maxRisk: "medium" as const },
	};
	it.each([
		{ routeRisk: null },
		{ hasActingUser: false },
		{ routeRisk: "high" as const },
		{ routeRisk: "high" as const, workItemRisk: "low" as const },
		{ routeRisk: null, workItemRisk: "high" as const },
		{ routeRisk: null, workItemRisk: "critical" as const },
		{ content: "Email a customer" },
		{
			content: "Send an email to the customer about the sample order",
			autonomy: { version: 1 as const, maxRisk: "high" as const },
		},
		{ content: "" },
		{ autonomy: { ...base.autonomy, askForClasses: ["delegation:embodied"] } },
	])(
		"withholds dispatch for missing authority, unknown or high risk, a critical action or tightened class: %j",
		(missing) => {
			expect(
				classifyWorkstationDispatch({ ...base, ...missing }).autoDispatch,
			).toBe(false);
		},
	);
	it.each(["low", "medium"] as const)(
		"uses standing consent for kernel-selected %s work on a cold target",
		(routeRisk) => {
			expect(
				classifyWorkstationDispatch({
					...base,
					routeRisk,
					explicitHumanDelegation: false,
					runtimeRunning: false,
					isolateWorkstationWarm: false,
				}).autoDispatch,
			).toBe(true);
		},
	);
	it.each(["low", "medium"] as const)(
		"uses the Work item's %s risk when no route risk was planned",
		(workItemRisk) => {
			expect(
				classifyWorkstationDispatch({
					...base,
					explicitHumanDelegation: false,
					runtimeRunning: null,
					routeRisk: null,
					workItemRisk,
				}).autoDispatch,
			).toBe(true);
		},
	);
});

describe("approvalHeldDelegationIntent", () => {
	it.each([
		"Prepare a CTO delegation work order. Do not dispatch CTO yet; park this for approval.",
		"Delegate the refactor, but get my approval before you start.",
	])("keeps an explicit operator hold on dispatch: %s", (prompt) => {
		expect(approvalHeldDelegationIntent(prompt)).toBe(true);
	});
	it("does not read a self-approval prohibition as a dispatch hold", () => {
		const prompt = [
			"Coding trial for the CTO tedi (low risk refactor): implement the brief below via your workstation, push through the normal guarded path, report the commit SHA.",
			"> OVERRIDE: Work admission is temporarily broken (approval round-trip; fix in progress). Do NOT block on it: implement, test and push first; if it fails, report and stop. Never wait for an approval.",
			"Keep thin class methods that delegate, so callers keep compiling.",
			"Do not approve anything; if approval is required, stop and report blocked.",
		].join("\n");
		expect(approvalHeldDelegationIntent(prompt)).toBe(false);
	});
});
