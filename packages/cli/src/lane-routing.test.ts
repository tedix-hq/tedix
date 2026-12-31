import { platformRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import {
	executionSettings,
	routingPolicySchema,
} from "@tedix/api-contract/schemas/runner-routing";
import { linkedDesktopCapability } from "@tedix/api-contract/schemas/work-agent-runs";
import { runnerRequirements } from "@tedix/api-contract/utils/runner-requirements";
import { describe, expect, it } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DispatchItem } from "./lane-dispatch-projection";
import type { Receipt } from "./lane-receipts";
import {
	LocalExecutorPaceError,
	openCodeProviderFailureNote,
	PROVIDER_AUTH_FAILURE_NOTE,
} from "./lane-routing";
import { routeAdoptedSession } from "./run-adopted-route";
import { RunnerOffers } from "./runner-offers";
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
import { placementCapabilitiesFor } from "./scheduler-placement-capabilities";
import { offerWork } from "./runner-offer-routing";

it("names a missing provider permission instead of reporting a sign-in failure", () => {
	// OpenCode labels Bedrock's Marketplace refusal provider.auth (status 401).
	const raw =
		'{"type":"provider.auth","status":401,"message":"Your subscription to the model could not be established. Reason: AccessDeniedError [AccessDeniedException]: User: arn:aws:iam::123456789012:user/runner is not authorized to perform: aws-marketplace:Subscribe on resource: * because no identity-based policy allows the aws-marketplace:Subscribe action."}';
	const note = openCodeProviderFailureNote(raw)!;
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
			expect(args[5]).toContain(
				'tedis.get_routing_profile({scope: "organization"',
			);
			return { mode, profile: { effective: { defaultRoute, routes } } };
		},
	);
	expect(result).toEqual({ ...mode, defaultRoute, routes });
});

const ready = { available: true };
const available = { codex: ready, "claude-code": ready, devin: ready };

it("can place inherited work with only one available subscription runner", () => {
	const { policy } = parseRunnerPolicyResult({
		current: null,
		inherited: platformRunnerPolicy,
	})!;
	const routing = { ...policy.routing, budgetFiles: {} };
	for (const [executor, labels] of [
		["devin", {}],
		["antigravity", { size: "small" }],
		["cursor", { risk: "high" }],
		["devin", { priority: "urgent" }],
	] as const) {
		expect(
			routeLocalWork(
				{ executor: "any-local", ...labels },
				routing,
				{ [executor]: ready },
				{},
			).executor,
		).toBe(executor);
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
				const settings = agentExecutionSettings(placement.permission ?? {});
				const flags = executionFlags(executor, settings);
				if (executor === "codex") {
					const sandbox = development ? "workspace-write" : "read-only";
					expect(flags).toContain(`sandbox_mode="${sandbox}"`);
					expect(flags).toContain('approval_policy="never"');
					expect(flags).toContain(
						"sandbox_workspace_write.network_access=false",
					);
					expect(flags).toContain("sandbox_workspace_write.writable_roots=[]");
				} else {
					expect(flags[flags.indexOf("--permission-mode") + 1]).toBe(
						development ? "acceptEdits" : "dontAsk",
					);
					expect(flags).toContain("--restricted");
					expect(flags).toContain("--strict-mcp-config");
					expect(flags).toContain(
						development
							? "--tools=Read,Glob,Grep,Edit,Write"
							: "--tools=Read,Glob,Grep",
					);
				}
			}
			expect(() =>
				routeLocalWork(
					{ executor: "opencode", tags: ["security"] },
					policy,
					{ ...available, opencode: ready },
					{},
					undefined,
					{ offer: "all" },
				),
			).toThrow(`no configured route for the ${boundary} boundary`);
		},
	);

	it("rejects rules that mix bounded routes with unrestricted fallbacks", () => {
		const rule = testRoutingPolicy.rules[0]!;
		const [codex, ...fallbacks] = rule.routes;
		expect(
			routingPolicySchema.safeParse({
				...testRoutingPolicy,
				rules: [
					{
						...rule,
						routes: [
							{ ...codex, permission: { boundary: "inspection" } },
							...fallbacks,
						],
					},
				],
			}).success,
		).toBe(false);
	});

	it("refuses unsupported harnesses and explicit permission overrides", async () => {
		const permission = { boundary: "inspection" } as const;
		expect(() => executionSettings("t3", { permission })).toThrow(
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

it("migrates a hosted balance only to a unique provider", () => {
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

it("resumes a run on the weekly pace of its own subscription", () => {
	const now = Date.now();
	const provider = (id: string, usedPercent: number) => ({
		id,
		available: true,
		headroom: () => 100 - usedPercent,
		quota: () => ({
			observedAt: now,
			source: "native" as const,
			windows: [
				{
					name: "Weekly",
					usedPercent,
					resetAt: now + 2 * 86_400_000,
					durationMinutes: 10_080,
				},
			],
		}),
	});
	const policy = routingPolicySchema.parse({
		...testRoutingPolicy,
		rules: [
			{
				name: "general",
				tags: [],
				sizes: [],
				risks: [],
				routes: [
					{ executor: "t3", model: "codex/gpt-6.2-sol" },
					{ executor: "t3", model: "claudeAgent/claude-opus-5-6" },
				],
			},
		],
	});
	const offers = new RunnerOffers({
		policy,
		availability: {
			t3: {
				available: true,
				t3: {
					environmentId: "test",
					capabilities: [],
					providers: [provider("codex", 60), provider("claudeAgent", 7)],
				},
			},
		},
		budgets: {},
		attemptQuota: new Map(),
		ownerEnv: {},
		deps: {
			hasRepository: () => true,
			machineAdmission: { sharedAccountLoad: () => new Map() },
		},
		options: { repo: tmpdir() },
		directory: join(tmpdir(), `tedix-resume-pace-${now}`),
		reviewExcludedLane: () => undefined,
		identityApproval: () => undefined,
		log: () => {},
	} as unknown as ConstructorParameters<typeof RunnerOffers>[0]);
	const item = {
		id: "11111111-1111-4111-8111-111111111111",
		version: 1,
		executorType: "external_agent",
		executorId: "t3",
	} as DispatchItem;
	expect(offers.route(item, "t3", policy, { stick: true })).toMatchObject({
		model: "codex/gpt-6.2-sol",
		pace: { usedPercent: 60 },
	});
	expect(
		routeAdoptedSession(
			offers,
			item,
			policy,
			{ model: "claudeAgent/claude-opus-5-6" } as Receipt,
			"t3",
		),
	).toMatchObject({
		model: "claudeAgent/claude-opus-5-6",
		headroom: 93,
		pace: { usedPercent: 7 },
	});
});

it("continues a hosted run on a fallback route without that route's effort", () => {
	const offers = {
		route: () => ({
			executor: "t3",
			model: "opencode/azure/gpt-6.2-sol",
			effort: "high",
			options: undefined,
		}),
		modelAllowance: () => ({ headroom: undefined, pace: undefined }),
	} as unknown as Pick<RunnerOffers, "route" | "modelAllowance">;
	const item = {
		id: "11111111-1111-4111-8111-111111111111",
		version: 1,
		executorType: "external_agent",
		executorId: "t3",
	} as DispatchItem;
	const selection = routeAdoptedSession(
		offers,
		item,
		testRoutingPolicy,
		{ model: "opencode/azure/gpt-6.2-sol" } as Receipt,
		"t3",
	);
	expect(selection.effort).toBeUndefined();
	expect(selection.model).toBe("opencode/azure/gpt-6.2-sol");
});

it("shares picks by allowance per hour and waits when both plans are over the line", () => {
	const now = Date.parse("2026-12-25T23:07:00Z");
	const plan = (id: string, usedPercent: number, hoursLeft: number) => ({
		id,
		available: true,
		headroom: () => 100 - usedPercent,
		quota: () => ({
			observedAt: now,
			source: "native" as const,
			windows: [
				{
					name: "Weekly",
					usedPercent,
					resetAt: now + hoursLeft * 3_600_000,
					durationMinutes: 10_080,
				},
			],
		}),
	});
	const routes = ["codex/gpt-6.2-sol", "claudeAgent/claude-opus-5-6"].flatMap(
		(model) =>
			(["mechanical", "general"] as const).map((tier) => ({
				executor: "t3" as const,
				model,
				tier,
			})),
	);
	const policy = routingPolicySchema.parse({
		...testRoutingPolicy,
		rules: [{ name: "general", tags: [], sizes: [], risks: [], routes }],
	});
	const providerPicks: Record<string, number> = {};
	const pick = (...providers: ReturnType<typeof plan>[]) =>
		routeLocalWork(
			{ executor: "t3" },
			policy,
			{
				t3: {
					available: true,
					t3: { environmentId: "test", capabilities: [], providers },
				},
			},
			{},
			now,
			{ providerPicks },
		).model;
	expect(pick(plan("codex", 1, 167), plan("claudeAgent", 32, 53))).toBe(
		"claudeAgent/claude-opus-5-6",
	);
	expect(pick(plan("codex", 32, 53), plan("claudeAgent", 1, 167))).toBe(
		"codex/gpt-6.2-sol",
	);
	for (let index = 0; index < 12; index++) {
		const model = pick(plan("codex", 10, 96), plan("claudeAgent", 10, 48));
		const provider = model!.split("/")[0]!;
		providerPicks[provider] = (providerPicks[provider] ?? 0) + 1;
	}
	expect(providerPicks).toEqual({ codex: 4, claudeAgent: 8 });
	expect(pick(plan("codex", 60, 120), plan("claudeAgent", 32, 53))).toBe(
		"claudeAgent/claude-opus-5-6",
	);
	expect(() =>
		pick(plan("codex", 60, 120), plan("claudeAgent", 80, 53)),
	).toThrow(LocalExecutorPaceError);
});

describe("local capability routing", () => {
	const reviewPolicy = routingPolicySchema.parse({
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
		} satisfies (typeof reviewPolicy.rules)[number]["routes"][number];
		const check = (capabilities: string[], demoSurfaces?: string[]) =>
			placementCapabilitiesFor(
				{ capabilities, demoSurfaces },
				route,
				ready,
				undefined,
			);
		expect(check(web).reason).toContain("demo-web");
		expect(check(web, ["web"]).reason).toBeUndefined();
		expect(check(desktop, ["web", "desktop"]).reason).toBeDefined();
		expect(runnerRequirements({ title: "Fix desktop app layout" })).toEqual([]);
	});

	it("only schedules a Desktop Check on a route and host equipped for native QA", () => {
		const policy = routingPolicySchema.parse({
			...reviewPolicy,
			rules: [
				{
					...reviewPolicy.rules[0],
					routes: [
						reviewPolicy.rules[0]!.routes[0],
						{
							executor: "claude-code",
							model: "review-example",
							capabilities: ["computer-use", "demo-desktop"],
						},
					],
				},
			],
		});
		const check: DispatchItem = {
			id: "desktop-check",
			title: "Check: Verify the published app",
			description: null,
			workKind: "research",
			disposition: "accepted",
			startAt: null,
			projectId: null,
			acceptanceContract: null,
			accountableOwnerType: null,
			accountableOwnerId: null,
			attemptGrantCount: 0,
			executorId: "any-local",
			executorType: "external_agent",
			metadata: { reviewStep: "check", tags: ["qa:desktop"] },
			version: 1,
		};
		const route = (
			ownerEnv: NodeJS.ProcessEnv,
			item = check,
			eligible: typeof available | Pick<typeof available, "codex"> = available,
		) =>
			routeLocalWork(
				offerWork(item, item.executorId!, {
					ownerEnv,
					machineWritesOff: false,
					hasRepository: () => false,
				}),
				policy,
				eligible,
				{},
			);
		const controls = { TEDIX_RUNNER_COMPUTER_USE: "1" };
		const prepared = { ...controls, TEDIX_QA_SURFACES: "desktop" };
		expect(() => route(prepared, check, { codex: ready })).toThrow(
			/lacks required capability (computer-use|demo-desktop)/,
		);
		expect(() => route(controls)).toThrow(
			/lacks required capability demo-desktop/,
		);
		if (process.platform === "darwin") {
			expect(() => route({ TEDIX_QA_SURFACES: "desktop" })).toThrow(
				/lacks required capability computer-use/,
			);
			expect(route(prepared).executor).toBe("claude-code");
		}
		// After assignment, a principal capability grant still does not equip a host.
		const assigned = {
			...check,
			executorId: "claude-code",
			metadata: { reviewStep: "check" },
			requiredCapabilities: ["computer_use"],
		};
		expect(() => route({}, assigned)).toThrow(
			/lacks required capability computer-use/,
		);
		expect(route(controls, assigned).executor).toBe("claude-code");
		// Moving a task cannot reuse the previous agent's grants.
		const moving = offerWork({ ...assigned, metadata: {} }, "codex", {
			ownerEnv: {},
			machineWritesOff: false,
			hasRepository: () => false,
		});
		expect(() => routeLocalWork(moving, policy, { codex: ready }, {})).toThrow(
			/lacks required capability/,
		);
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
		const work = {
			executor: "any-local",
			capabilities: ["browser", linkedDesktopCapability("device-a")],
		};
		expect(
			routeLocalWork(
				{ ...work, linkedDesktopId: "device-a" },
				reviewPolicy,
				available,
				{},
			).executor,
		).toBe("codex");
		for (const linkedDesktopId of [undefined, "device-b"]) {
			expect(() =>
				routeLocalWork(
					{ ...work, linkedDesktopId },
					reviewPolicy,
					available,
					{},
				),
			).toThrow("No eligible local executor");
		}
		expect(() =>
			routeLocalWork(
				{ ...work, linkedDesktopId: "device-a" },
				reviewPolicy,
				{ "claude-code": ready },
				{},
			),
		).toThrow("No eligible local executor");
	});

	it("lets a Check use the original harness when the other route has no capacity", () => {
		const work = { executor: "any-local" };
		const options = { preferDifferentExecutor: "codex" };
		const now = 100_000;
		expect(
			routeLocalWork(work, reviewPolicy, available, {}, now, options).executor,
		).toBe("claude-code");
		const budgets = {
			"claude-code": {
				source: "native" as const,
				observedAt: now,
				backoffUntil: now + 1,
			},
		};
		expect(
			routeLocalWork(work, reviewPolicy, available, budgets, now, options)
				.executor,
		).toBe("codex");
		expect(() =>
			routeLocalWork(
				{ ...work, excludedExecutors: ["codex"] },
				reviewPolicy,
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
			...testRoutingPolicy,
			workModels: [
				{
					workItemId: pinned,
					executor: "devin",
					model: "claude-opus-5-5-medium",
				},
			],
		});
		expect(() =>
			routeLocalWork({ executor: "codex", id: pinned }, policy, available, {}),
		).toThrow("pins its model to devin");
		const work = { executor: "any-local", id: pinned };
		expect(routeLocalWork(work, policy, available, {})).toMatchObject({
			executor: "devin",
			model: "claude-opus-5-5-medium",
		});
		expect(() =>
			routeLocalWork(
				work,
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
