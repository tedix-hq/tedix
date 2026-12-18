import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { DelegationProfile } from "@tedix/api-contract/contracts/earned-delegation";
import type { PolicyPack } from "@tedix/api-contract/schemas/control-plane";
import { act } from "react";
import { createRoot } from "react-dom/client";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";

const delegationApi = vi.hoisted(() => ({
	getProfile: vi.fn(),
	listPermissions: vi.fn(),
	listDecisions: vi.fn(),
	listActivities: vi.fn(),
	decideDecision: vi.fn(),
	setPermission: vi.fn(),
}));
const tedisApi = vi.hoisted(() => ({ get: vi.fn(), list: vi.fn() }));
const appGatingApi = vi.hoisted(() => ({ runtimeTools: vi.fn() }));
const auditApi = vi.hoisted(() => ({ getByResource: vi.fn() }));
const controlPlaneApi = vi.hoisted(() => ({
	listPolicyPackRevisions: vi.fn(),
	diffPolicyPackRevisions: vi.fn(),
	rollbackPolicyPackRevision: vi.fn(),
	listTediControlPlaneBindingHistory: vi.fn(async () => ({ data: [] })),
}));
const viewer = vi.hoisted(() => ({
	role: "owner",
	permissions: [] as string[],
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		earnedDelegation: delegationApi,
		tedis: tedisApi,
		appGating: appGatingApi,
		controlPlane: controlPlaneApi,
		audit: auditApi,
	},
}));
vi.mock("@/lib/use-os-preferences", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/use-os-preferences")>()),
	useOsOperationalContext: () => ({
		data: {
			authority: { role: viewer.role, permissions: viewer.permissions },
		},
	}),
}));

import { formatMinorUnits } from "./delegation-yield-panel";
import { TediAuthority } from "./tedi-authority";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const TEDI_ID = "11111111-1111-4111-8111-111111111111";
const T = "2026-08-12T08:30:00.000Z";

type Entrustment = DelegationProfile["entrustments"][number];

const activity = (name: string): Entrustment["activity"] => ({
	id: "aaaaaaaa-0000-4000-8000-000000000001",
	organizationId: "aaaaaaaa-0000-4000-8000-0000000000ff",
	key: "publish_revenue_summary",
	version: 2,
	supersedesId: null,
	roleTemplateId: null,
	name,
	description: null,
	status: "active",
	taskFamily: "reporting",
	riskLevel: "medium",
	maximumLevel: "execute_reviewed",
	actionPatterns: ["reports.publish"],
	toolIds: ["publish_report"],
	rubric: {},
	rubricHash: "rubric",
	evidencePolicy: {
		minimumVerifiedObservations: 3,
		minimumDistinctVerifierPrincipals: 2,
		maximumFailureRate: 0.2,
		maximumPolicyViolationSeverity: 0,
		maximumEvidenceAgeDays: 90,
		requireNonTrivialWork: true,
		minimumReliabilityLowerBound: 0.5,
		minimumMeanComplexity: 0.25,
		minimumTaskFamilies: 1,
		minimumCalibrationScore: 0.7,
		minimumEscalationQuality: 0.7,
		requireLearningTransfer: false,
	},
	evidencePolicyHash: "evidence",
	createdAt: T,
	updatedAt: T,
});

const entrustment = (
	id: string,
	effectiveStatus: Entrustment["effectiveStatus"],
	name = "Publish the weekly revenue summary",
): Entrustment => ({
	id,
	organizationId: "aaaaaaaa-0000-4000-8000-0000000000ff",
	tediId: TEDI_ID,
	roleAssignmentId: null,
	activityId: "aaaaaaaa-0000-4000-8000-000000000001",
	level: "execute_reviewed",
	status: effectiveStatus === "revoked" ? "revoked" : "active",
	scope: {
		actions: ["reports.publish", "orders.read"],
		toolIds: ["publish_report"],
		environments: ["production"],
		spendPermission: "none",
		budgetPolicyId: null,
		constraints: {},
	},
	revision: 1,
	lastCertifiedAt: T,
	expiresAt: null,
	nextReviewAt: "2026-09-12T08:30:00.000Z",
	restrictedAt: null,
	reason: null,
	lastDecisionId: "aaaaaaaa-0000-4000-8000-000000000009",
	activityVersion: 2,
	rubricHash: "rubric",
	evidencePolicyHash: "evidence",
	evidenceSnapshotHash: "snapshot",
	grantedByType: "user",
	grantedById: "owner@tedix.dev",
	createdAt: T,
	updatedAt: T,
	effectiveStatus,
	activity: activity(name),
});

const role = (): NonNullable<DelegationProfile["activeRole"]> => ({
	id: "aaaaaaaa-0000-4000-8000-000000000005",
	organizationId: "aaaaaaaa-0000-4000-8000-0000000000ff",
	tediId: TEDI_ID,
	roleTemplateId: null,
	roleKey: "revenue_analyst",
	roleName: "Revenue analyst",
	status: "active",
	careerStage: "operator",
	assignedAt: T,
	stageChangedAt: T,
	endedAt: null,
	revision: 1,
	lastDecisionId: "aaaaaaaa-0000-4000-8000-000000000009",
	evidenceSnapshotHash: "snapshot",
	metadata: null,
	createdAt: T,
	updatedAt: T,
});

const profile = (
	overrides: Partial<DelegationProfile> = {},
): DelegationProfile => ({
	tediId: TEDI_ID,
	activeRole: role(),
	roleHistory: [role()],
	validatedExperience: {
		formulaVersion: "validated-experience-v1",
		descriptiveOnly: true,
		authorityEffect: "none",
		provisional: true,
		limitations: [],
		points: 700,
		maxPoints: 3000,
		validatedUnits: 7,
		uncappedUnits: 8.5,
		creditedOpportunities: 21,
		negativeOpportunities: 1,
		maximumPolicyViolationSeverity: 0,
		standing: "clear",
		observationsEvaluated: 40,
		truncated: false,
		saturated: false,
		lastValidatedAt: T,
		taskFamilies: [],
	},
	delegationYield: {
		metric: "verified_value_per_owner_review_hour",
		authorityEffect: "none",
		measurementStatus: "partial",
		provisional: true,
		coverage: "observed_issued_work_items_only",
		observedOpportunities: 12,
		issuedOpportunities: 15,
		reviewedOpportunities: 10,
		valueCertifiedOpportunities: 6,
		ownerReviewMinutes: 120,
		valueByCurrency: [],
		costByCurrency: [],
		truncated: false,
		limitations: ["Coverage limited to observed issued Work Items"],
	},
	entrustments: [entrustment("e1", "active")],
	ownerGrants: [],
	...overrides,
});

it("formats spend in the currency's own minor-unit scale", () => {
	expect(formatMinorUnits(250_000, "USD")).toContain("2,500");
	// JPY has no minor unit — a blind /100 would understate it 100x.
	expect(formatMinorUnits(2500, "JPY")).toContain("2,500");
});

const cleanups: Array<() => void> = [];

function renderSection() {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	const render = (tediId: string) =>
		act(() => {
			root.render(
				<QueryClientProvider client={client}>
					<TediAuthority tediId={tediId} />
				</QueryClientProvider>,
			);
		});
	render(TEDI_ID);
	cleanups.push(() => {
		act(() => root.unmount());
		container.remove();
	});
	return { container, client, render };
}

async function flush() {
	await act(async () => {
		for (let tick = 0; tick < 5; tick += 1) {
			await new Promise((resolve) => setTimeout(resolve, 0));
		}
	});
}

beforeEach(() => {
	for (const mock of Object.values(delegationApi)) mock.mockReset();
	appGatingApi.runtimeTools.mockReset().mockResolvedValue([]);
	delegationApi.getProfile.mockResolvedValue(profile());
	delegationApi.listPermissions.mockResolvedValue({
		tediId: TEDI_ID,
		permissions: [],
	});
	delegationApi.listDecisions.mockResolvedValue({
		decisions: [],
		nextCursor: null,
	});
	delegationApi.listActivities.mockResolvedValue({
		activities: [],
		nextCursor: null,
	});
	tedisApi.get.mockResolvedValue({ id: TEDI_ID, displayName: "CTO Tedi" });
	for (const mock of Object.values(controlPlaneApi)) mock.mockReset();
	tedisApi.list.mockResolvedValue({ data: [] });
	auditApi.getByResource.mockReset();
	auditApi.getByResource.mockResolvedValue({ data: [] });
	viewer.role = "owner";
	viewer.permissions = [];
});

afterEach(() => {
	while (cleanups.length > 0) cleanups.pop()?.();
});

const PACK = (
	version: number,
	overrides: Partial<PolicyPack> = {},
): PolicyPack => ({
	id: `00000000-0000-4000-8000-00000000000${version}`,
	organizationId: "aaaaaaaa-0000-4000-8000-0000000000ff",
	name: "Support policy",
	slug: "support-policy",
	description: null,
	scope: "organization",
	target: "tedi",
	status: "active",
	version,
	supersedesRevisionId: null,
	rollbackOfRevisionId: null,
	changeSummary: `Change ${version}`,
	publishedAt: T,
	publishedBy: "user-1",
	definition: { refunds: version },
	createdAt: T,
	updatedAt: T,
	...overrides,
});

const buttonNamed = (root: ParentNode, name: string) =>
	Array.from(root.querySelectorAll("button")).find(
		(button) => button.textContent === name,
	);

it("renders an unknown recent change in plain language", async () => {
	const action = "tedi.settings.updated";
	auditApi.getByResource.mockResolvedValue({
		data: [
			{
				id: "change-1",
				action,
				actorType: "service",
				actorId: "tedix",
				timestamp: T,
			},
		],
	});
	const { container } = renderSection();
	await flush();

	const row = container.querySelector(`[data-change-action="${action}"]`);
	expect(row?.textContent).toContain("Changed this tedi's settings");
	expect(row?.textContent).not.toContain(action);
});

describe("TediAuthority delegation decisions", () => {
	const DECISION_ID = "bbbbbbbb-0000-4000-8000-000000000001";
	const pendingDecision = {
		id: DECISION_ID,
		kind: "grant_entrustment",
		status: "proposed",
		tediId: TEDI_ID,
		proposedById: "proposer-agent",
		toEntrustmentLevel: "execute_reviewed",
		proposalExpiresAt: "2026-09-12T08:30:00.000Z",
		evidenceRefs: ["evidence://one"],
	};
	const approve = (container: HTMLElement) =>
		[...container.querySelectorAll("button")].find(
			(b) => b.textContent === "Approve",
		);

	it("lets an approver approve a pending decision", async () => {
		delegationApi.listDecisions.mockResolvedValue({
			decisions: [pendingDecision],
			nextCursor: null,
		});
		delegationApi.decideDecision.mockResolvedValue({});
		const { container } = renderSection();
		await flush();
		await act(async () => {
			approve(container)?.click();
		});
		await flush();
		expect(delegationApi.decideDecision).toHaveBeenCalledWith({
			decisionId: DECISION_ID,
			approved: true,
		});
	});
});

describe("TediAuthority policy history", () => {
	const v1 = PACK(1);
	const v2 = PACK(2);
	const v3 = PACK(3);

	beforeEach(() => {
		tedisApi.get.mockResolvedValue({
			id: TEDI_ID,
			displayName: "CTO Tedi",
			policyPackId: v3.id,
		});
		controlPlaneApi.listPolicyPackRevisions.mockResolvedValue({
			data: [v3, v2, v1],
		});
		controlPlaneApi.diffPolicyPackRevisions.mockImplementation(
			async (input: { id: string; otherId: string }) => ({
				fromRevisionId: input.id,
				toRevisionId: input.otherId,
				changes: [
					{ path: "$.refunds", kind: "changed", before: 1, after: 3 },
					{ path: "$.escalate", kind: "added", after: "manager" },
				],
			}),
		);
	});

	it("restores the chosen older revision against the pinned version", async () => {
		viewer.role = "admin";
		viewer.permissions = ["settings:manage"];
		controlPlaneApi.rollbackPolicyPackRevision.mockResolvedValue(
			PACK(4, { rollbackOfRevisionId: v1.id }),
		);
		const { container } = renderSection();
		await flush();
		const row = container.querySelector(`[data-revision-id="${v1.id}"]`);
		await act(async () => buttonNamed(row!, "Restore")?.click());
		await flush();
		expect(controlPlaneApi.rollbackPolicyPackRevision).not.toHaveBeenCalled();
		const dialog = document.querySelector('[role="alertdialog"]');
		await act(async () => buttonNamed(dialog!, "Restore")?.click());
		await flush();
		expect(controlPlaneApi.rollbackPolicyPackRevision).toHaveBeenCalledWith({
			id: v3.id,
			targetRevisionId: v1.id,
			tediId: TEDI_ID,
			expectedVersion: 3,
			changeSummary: "Restored version 1 for CTO Tedi",
		});
	});
});
