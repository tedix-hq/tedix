import { platformRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import {
	executionSettings,
	routingPolicySchema,
} from "@tedix/api-contract/schemas/runner-routing";
import { runnerRequirements } from "@tedix/api-contract/utils/runner-requirements";
import { placementCapabilitiesFor } from "./scheduler-placement-capabilities";
import { linkedDesktopCapability } from "@tedix/api-contract/schemas/work-agent-runs";
import { describe, expect, it } from "bun:test";
import {
	openCodeProviderFailureNote,
	PROVIDER_AUTH_FAILURE_NOTE,
} from "./lane-routing";
import { routeLocalWork } from "./scheduler-placement";
import { testRoutingPolicy } from "./lane-routing.fixture";
import {
	agentExecutionSettings,
	executionFlags,
} from "./lane-execution-settings";
import { openCodeAdapter } from "./opencode-agent-adapter";
import {
	parseRunnerPolicyResult,
	readOrganizationRoutingProfile,
} from "./runner-policy-client";

it("names a missing provider permission instead of reporting a sign-in failure", () => {
	// OpenCode labels Bedrock's Marketplace refusal provider.auth (status 401).
	const raw =
		'{"type":"provider.auth","status":401,"message":"Your subscription to the model could not be established. Reason: AccessDeniedError [AccessDeniedException]: User: arn:aws:iam::123456789012:user/runner is not authorized to perform: aws-marketplace:Subscribe on resource: * because no identity-based policy allows the aws-marketplace:Subscribe action."}';
	const note = openCodeProviderFailureNote(raw)!;
	expect(note).not.toBe(PROVIDER_AUTH_FAILURE_NOTE);
	expect(note).toContain("grant aws-marketplace:Subscribe");
	// The lane's wrapped final message reads back as the same setup failure.
	expect(openCodeProviderFailureNote(`${note}: rejected.`)).toBe(note);
	expect(openCodeProviderFailureNote('{"type":"provider.auth"}')).toBe(
		PROVIDER_AUTH_FAILURE_NOTE,
	);
});

it("reads the selected organization's routing mode and saved route preferences", async () => {
	const mode = {
		mode: "economy",
		source: "organization",
		economySuccessFloor: 0.9,
	} as const;
	const defaultRoute = { tool: "codex", model: "gpt-6", effort: "high" };
	const routes = [
		{ tool: "claude-code", model: null, effort: null, enabled: false },
	];
	const result = await readOrganizationRoutingProfile(
		{ workspace: "connect", organization: "org_example" },
		{ TEDIX_EXTERNAL_AGENT: "test-agent" },
		async (args) => {
			expect(args.slice(0, 5)).toEqual([
				"--workspace",
				"connect",
				"--organization",
				"org_example",
				"code",
			]);
			return { mode, profile: { effective: { defaultRoute, routes } } };
		},
	);
	expect(result).toEqual({ ...mode, defaultRoute, routes });
});

const available = {
	codex: { available: true },
	"claude-code": { available: true },
	cursor: { available: true },
	opencode: { available: true },
	devin: { available: true },
	tedi: { available: false },
};

it("can place inherited work with only one available subscription runner", () => {
	const policy = parseRunnerPolicyResult({
		current: null,
		inherited: platformRunnerPolicy,
	})!.policy.routing;
	for (const executor of ["devin", "antigravity", "cursor"] as const) {
		for (const labels of [
			{},
			{ size: "small" },
			{ risk: "high" },
			{ priority: "urgent" },
		]) {
			expect(
				routeLocalWork(
					{ executor: "any-local", ...labels },
					{ ...policy, budgetFiles: {} },
					{ [executor]: { available: true } },
					{},
				).executor,
			).toBe(executor);
		}
	}
});

describe("runner autonomy boundaries", () => {
	it.each(["inspection", "development", "review"] as const)(
		"keeps %s through routing and the adapter settings for both supported harnesses",
		(boundary) => {
			const development = boundary === "development";
			const rule = testRoutingPolicy.rules[0]!;
			const bounded = {
				...rule,
				routes: rule.routes.slice(0, 2).map((route) => ({
					...route,
					permission: { boundary },
				})),
			};
			const policy = routingPolicySchema.parse({
				...testRoutingPolicy,
				rules: [bounded, ...testRoutingPolicy.rules.slice(1)],
			});
			for (const executor of ["codex", "claude-code"] as const) {
				const placement = routeLocalWork(
					{ executor, tags: ["security"] },
					policy,
					available,
					{},
				);
				expect(placement.permission).toEqual({ boundary });
				const flat = JSON.parse(JSON.stringify(placement.permission));
				const settings = agentExecutionSettings(flat);
				const flags = executionFlags(executor, settings);
				if (executor === "codex") {
					const sandbox = development ? "workspace-write" : "read-only";
					expect(placement.effectivePermission).toEqual({
						sandbox,
						approval: "never",
					});
					expect(flags).toContain(`sandbox_mode="${sandbox}"`);
					expect(flags).toContain('approval_policy="never"');
					expect(flags).toContain(
						"sandbox_workspace_write.network_access=false",
					);
					expect(flags).toContain("sandbox_workspace_write.writable_roots=[]");
				} else {
					expect(placement.effectivePermission).toEqual({
						mode: development ? "acceptEdits" : "dontAsk",
					});
					expect(flags).toContain("--restricted");
					expect(flags).toContain("--strict-mcp-config");
					expect(flags).toContain(
						development
							? "--tools=Read,Glob,Grep,Edit,Write"
							: "--tools=Read,Glob,Grep",
					);
				}
				expect(placement.permissionLimits).toContain("no approval prompts");
			}
			expect(() =>
				routeLocalWork(
					{ executor: "opencode", tags: ["security"] },
					policy,
					available,
					{},
					undefined,
					{ offer: "all" },
				),
			).toThrow(`no configured route for the ${boundary} boundary`);
			expect(
				routingPolicySchema.safeParse({
					...policy,
					rules: [{ ...bounded, routes: [...bounded.routes, rule.routes[0]] }],
				}).success,
			).toBe(false);
		},
	);

	it("refuses unsupported harnesses and explicit permission overrides", async () => {
		const permission = { boundary: "inspection" } as const;
		for (const executor of ["opencode", "pi", "local-pi", "t3"])
			expect(() => executionSettings(executor, { permission })).toThrow(
				"cannot enforce the inspection boundary",
			);
		expect(() =>
			executionSettings("codex", {
				permission: { ...permission, sandbox: "danger-full-access" },
			}),
		).toThrow("native permissions");
		expect(() =>
			executionSettings("claude-code", {
				permission: { ...permission, mode: "bypassPermissions" },
			}),
		).toThrow("native permissions");
		await expect(
			openCodeAdapter().openSession({
				cwd: "/unused",
				model: "fictional/model",
				settings: permission,
			}),
		).rejects.toThrow("cannot enforce the inspection boundary");
	});
});

it("places inherited work and migrates a hosted balance only to a unique provider", () => {
	const now = Date.parse("2026-12-19T00:00:00Z");
	const expiresAt = "2027-01-01T00:00:00Z";
	const model = "opencode/azure/gpt-6.2-sol";
	const route = { executor: "t3" as const, model };
	const saved = {
		...platformRunnerPolicy,
		routing: {
			...platformRunnerPolicy.routing,
			nearLimitPercent: 0,
			rules: [
				{ name: "general", tags: [], sizes: [], risks: [], routes: [route] },
			],
			startupCredits: { "t3/opencode": { balanceUsd: 50, expiresAt } },
		},
	};
	const inherited = parseRunnerPolicyResult({
		current: null,
		inherited: platformRunnerPolicy,
	})!;
	const legacy = parseRunnerPolicyResult({
		current: {
			revision: 1,
			updatedAt: new Date(now).toISOString(),
			updatedBy: "owner",
			policy: saved,
		},
		inherited: platformRunnerPolicy,
	})!;
	expect(legacy.policy.routing.nearLimitPercent).toBe(0);
	expect(
		routeLocalWork(
			{ executor: "any-local" },
			{ ...inherited.policy.routing, budgetFiles: {} },
			{ codex: available.codex },
			{},
			now,
		),
	).toMatchObject({ executor: "codex" });
	const hosted = {
		t3: {
			available: true,
			t3: {
				environmentId: "test",
				capabilities: [],
				providers: [
					{
						id: "opencode",
						available: true,
						headroom: () => undefined,
					},
				],
			},
		},
	};
	const selectHosted = (policy: typeof legacy.policy.routing) =>
		routeLocalWork(
			{ executor: "t3" },
			{ ...policy, budgetFiles: {} },
			hosted,
			{},
			now,
		);
	expect(selectHosted(legacy.policy.routing).model).toBe(model);
	expect(legacy.policy.routing.startupCredits).toEqual({
		"t3/opencode/azure": { balanceUsd: 50, expiresAt },
		"t3/opencode/*": { balanceUsd: 0, expiresAt },
	});
	const mixed = structuredClone(saved);
	mixed.routing.rules[0]!.routes.push({
		executor: "t3",
		model: "opencode/amazon-bedrock/other",
	});
	const parsed = parseRunnerPolicyResult({
		current: { ...legacy, policy: mixed },
	})!;
	expect(parsed.policy.routing.startupCredits).toEqual({
		"t3/opencode/*": { balanceUsd: 50, expiresAt },
	});
	expect(() => selectHosted(parsed.policy.routing)).toThrow(
		"no credit assigned",
	);
	expect(parseRunnerPolicyResult({ current: parsed })).toEqual(parsed);
	expect(() =>
		selectHosted({
			...legacy.policy.routing,
			startupCredits: {
				...legacy.policy.routing.startupCredits,
				"t3/opencode/azure": { balanceUsd: 0, expiresAt },
			},
		}),
	).toThrow("startup credits are exhausted");
});

describe("local capability routing", () => {
	it("requires the correct controls and a prepared host even for coding QA", () => {
		const web = runnerRequirements({
			title: "Cutover QA: OS web, full user journeys",
		})!;
		const desktop = runnerRequirements({
			title: "Cutover QA: desktop app journeys",
		})!;
		const route = {
			executor: "codex",
			model: "example",
			capabilities: ["browser", "demo-web"],
		} as const;
		const check = (capabilities: string[], demoSurfaces?: string[]) =>
			placementCapabilitiesFor(
				{ capabilities, demoSurfaces },
				{ ...route, capabilities: [...route.capabilities] },
				available.codex,
				undefined,
			);
		expect(check(web).reason).toContain("demo-web");
		expect(check(web, ["web"]).reason).toBeUndefined();
		expect(check(desktop, ["web", "desktop"]).reason).toBeDefined();
		expect(runnerRequirements({ title: "Fix desktop app layout" })).toEqual([]);
	});

	it("learns a reported control for this revision without dropping earlier needs", () => {
		const metadata = {
			requiredCapabilities: ["resume"],
			runBlock: {
				kind: "capability",
				capability: "desktop-control",
				version: 4,
			},
		};
		expect(runnerRequirements({ metadata, version: 4 })).toEqual([
			"resume",
			"computer-use",
		]);
		expect(runnerRequirements({ metadata, version: 5 })).toEqual(["resume"]);
	});

	it("requires both the exact linked device and the requested desktop capability", () => {
		const policy = routingPolicySchema.parse({
			...testRoutingPolicy,
			rules: [
				{
					...testRoutingPolicy.rules.at(-1)!,
					routes: [
						{
							executor: "codex",
							model: "review-example",
							capabilities: ["browser"],
						},
						{ executor: "claude-code", model: "review-example" },
					],
				},
			],
		});
		const work = {
			executor: "any-local",
			capabilities: ["browser", linkedDesktopCapability("device-a")],
		};
		expect(
			routeLocalWork(
				{ ...work, linkedDesktopId: "device-a" },
				policy,
				available,
				{},
			).executor,
		).toBe("codex");
		for (const linkedDesktopId of [undefined, "device-b"]) {
			expect(() =>
				routeLocalWork({ ...work, linkedDesktopId }, policy, available, {}),
			).toThrow("No eligible local executor");
		}
		expect(() =>
			routeLocalWork(
				{ ...work, linkedDesktopId: "device-a" },
				policy,
				{ ...available, codex: { available: false } },
				{},
			),
		).toThrow("No eligible local executor");
	});

	it("lets a Check use the original harness when the other route has no capacity", () => {
		const policy = routingPolicySchema.parse({
			...testRoutingPolicy,
			rules: [
				{
					...testRoutingPolicy.rules.at(-1)!,
					routes: [
						{ executor: "codex", model: "review-example" },
						{ executor: "claude-code", model: "review-example" },
					],
				},
			],
		});
		const work = { executor: "any-local" };
		const options = { preferDifferentExecutor: "codex" };
		const now = 100_000;
		expect(
			routeLocalWork(work, policy, available, {}, now, options).executor,
		).toBe("claude-code");
		const budgets = {
			"claude-code": {
				source: "native" as const,
				observedAt: now,
				backoffUntil: now + 1,
			},
		};
		expect(
			routeLocalWork(work, policy, available, budgets, now, options).executor,
		).toBe("codex");
		expect(() =>
			routeLocalWork(
				{ ...work, excludedExecutors: ["codex"] },
				policy,
				available,
				budgets,
				now,
				options,
			),
		).toThrow("No eligible local executor");
	});

	it("fails closed on another executor for a pinned Work item", () => {
		const pinned = "33333333-3333-4333-8333-333333333333";
		const policy = routingPolicySchema.parse({
			...structuredClone(testRoutingPolicy),
			workModels: [
				{
					workItemId: pinned,
					executor: "devin",
					model: "claude-opus-5-5-medium",
				},
			],
		});
		// The item's id matches but its assigned executor does not.
		expect(() =>
			routeLocalWork({ executor: "codex", id: pinned }, policy, available, {}),
		).toThrow("pins its model to devin");
		expect(() =>
			routeLocalWork(
				{ executor: "claude-code", id: pinned },
				policy,
				available,
				{},
			),
		).toThrow("No eligible local executor");
		// An any-local assignment can only take the pinned executor's route.
		expect(
			routeLocalWork(
				{ executor: "any-local", id: pinned },
				policy,
				available,
				{},
			),
		).toMatchObject({ executor: "devin", model: "claude-opus-5-5-medium" });
		// The pinned executor down: the item waits rather than rerouting.
		expect(() =>
			routeLocalWork(
				{ executor: "any-local", id: pinned },
				policy,
				{
					...available,
					devin: { available: false, reason: "probe failed" },
				},
				{},
			),
		).toThrow("No eligible local executor");
	});
});
