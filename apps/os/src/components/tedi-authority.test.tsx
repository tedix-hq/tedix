import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { DelegationProfile } from "@tedix/api-contract/contracts/earned-delegation";
import type { PolicyPack } from "@tedix/api-contract/schemas/control-plane";
import { earnedDelegationProfileQueryOptions } from "@/lib/os-query-options";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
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
	// Governing verbs live on the settings:manage / earned-delegation:govern
	// plane. Present on the fake so the read-only assertion tests the component,
	// not the shape of the mock.
	grantEntrustment: vi.fn(),
	restrictEntrustment: vi.fn(),
	revokeEntrustment: vi.fn(),
	recordPromotionDecision: vi.fn(),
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

import {
	deriveObservedPromotionGaps,
	EarnedAuthorityPanel,
	EntrustmentRow,
	EntrustmentsEmpty,
	formatMinorUnits,
	PromotionGaps,
	sortEntrustments,
	standingVariant,
	TediAuthority,
	ValidatedExperienceMeter,
} from "./tedi-authority";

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

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

describe("deriveObservedPromotionGaps", () => {
	it("reports nothing for a profile with a role, credit, and active scope", () => {
		expect(deriveObservedPromotionGaps(profile())).toEqual([]);
	});

	it("names an unassigned role track", () => {
		expect(
			deriveObservedPromotionGaps(profile({ activeRole: null })).some((gap) =>
				gap.includes("role track"),
			),
		).toBe(true);
	});

	it("names zero credited held-out work", () => {
		const gaps = deriveObservedPromotionGaps(
			profile({
				validatedExperience: {
					...profile().validatedExperience,
					creditedOpportunities: 0,
				},
			}),
		);
		expect(gaps.some((gap) => gap.includes("held-out work"))).toBe(true);
	});

	it("distinguishes contested standing from blocked standing", () => {
		const contested = deriveObservedPromotionGaps(
			profile({
				validatedExperience: {
					...profile().validatedExperience,
					standing: "contested",
				},
			}),
		);
		const blocked = deriveObservedPromotionGaps(
			profile({
				validatedExperience: {
					...profile().validatedExperience,
					standing: "blocked",
				},
			}),
		);
		expect(contested.some((gap) => gap.includes("remediation"))).toBe(true);
		expect(blocked.some((gap) => gap.includes("policy violation"))).toBe(true);
	});

	it("flags a partly shown record", () => {
		expect(
			deriveObservedPromotionGaps(
				profile({
					validatedExperience: {
						...profile().validatedExperience,
						truncated: true,
					},
				}),
			).some((gap) => gap.includes("Only part of the record")),
		).toBe(true);
	});

	// An expired or revoked grant authorizes nothing. Counting it as scope would
	// declare authority the tedi does not have.
	it("treats a non-active entrustment as no earned operating scope", () => {
		expect(
			deriveObservedPromotionGaps(
				profile({ entrustments: [entrustment("e1", "expired")] }),
			).some((gap) => gap.includes("entrustment")),
		).toBe(true);
	});
});

describe("sortEntrustments", () => {
	it("puts what currently authorizes work first, lapsed last", () => {
		const sorted = sortEntrustments([
			entrustment("d", "revoked"),
			entrustment("c", "expired"),
			entrustment("b", "restricted"),
			entrustment("a", "active"),
		]);
		expect(sorted.map((row) => row.effectiveStatus)).toEqual([
			"active",
			"restricted",
			"expired",
			"revoked",
		]);
	});

	it("breaks ties on activity name so the order is total", () => {
		const sorted = sortEntrustments([
			entrustment("b", "active", "Zulu"),
			entrustment("a", "active", "Alpha"),
		]);
		expect(sorted.map((row) => row.activity.name)).toEqual(["Alpha", "Zulu"]);
	});

	it("does not mutate its input", () => {
		const input = [entrustment("b", "revoked"), entrustment("a", "active")];
		sortEntrustments(input);
		expect(input[0]?.effectiveStatus).toBe("revoked");
	});
});

describe("standingVariant", () => {
	it("escalates contested and blocked, never celebrates them", () => {
		expect(standingVariant("clear")).toBe("success");
		expect(standingVariant("contested")).toBe("warning");
		expect(standingVariant("blocked")).toBe("error");
	});
});

describe("formatMinorUnits", () => {
	it("uses the currency's own minor-unit scale", () => {
		expect(formatMinorUnits(250_000, "USD")).toContain("2,500");
		// JPY has no minor unit — a blind /100 would understate it 100x.
		expect(formatMinorUnits(2500, "JPY")).toContain("2,500");
	});

	it("names the unit honestly for a code the runtime cannot format", () => {
		expect(formatMinorUnits(1234, "NOTACURRENCY")).toContain(
			"NOTACURRENCY minor units",
		);
	});
});

// ---------------------------------------------------------------------------
// Presentational subcomponents
// ---------------------------------------------------------------------------

describe("ValidatedExperienceMeter", () => {
	it("states that points grant nothing, next to the bar", () => {
		const html = renderToStaticMarkup(
			<ValidatedExperienceMeter experience={profile().validatedExperience} />,
		);
		expect(html).toContain("never grant a");
		expect(html).toContain('data-filled="23"');
	});

	it("clamps a saturated profile to the canvas instead of overflowing it", () => {
		const html = renderToStaticMarkup(
			<ValidatedExperienceMeter
				experience={{
					...profile().validatedExperience,
					points: 9000,
					maxPoints: 3000,
				}}
			/>,
		);
		expect(html).toContain('data-filled="100"');
	});
});

describe("EntrustmentRow", () => {
	it("shows the level, the scope, and the review dates", () => {
		const html = renderToStaticMarkup(
			<EntrustmentRow entrustment={entrustment("e1", "active")} />,
		);
		expect(html).toContain("Execute with review");
		expect(html).toContain("reporting");
		expect(html).toContain("2 scoped actions");
		expect(html).toContain("No expiry recorded");
		expect(html).toContain('data-status="active"');
	});

	// relativeTime is a past-tense dialect whose "just now" cutoff swallows every
	// negative delta — it rendered a review a month out as "just now", telling an
	// operator that a live grant was already due.
	it("renders future review and expiry instants absolutely, never relatively", () => {
		const html = renderToStaticMarkup(
			<EntrustmentRow
				entrustment={{
					...entrustment("e1", "active"),
					expiresAt: "2027-01-04T08:30:00.000Z",
					nextReviewAt: "2026-09-12T08:30:00.000Z",
				}}
			/>,
		);
		expect(html).not.toContain("just now");
		expect(html).toContain("Sep 12, 2026");
		expect(html).toContain("Jan 4, 2027");
	});

	it("says spend is none rather than leaving it unstated", () => {
		const html = renderToStaticMarkup(
			<EntrustmentRow entrustment={entrustment("e1", "active")} />,
		);
		expect(html).toContain("spend none");
	});
});

describe("PromotionGaps", () => {
	// The server owns readiness. An empty gap list must never read as "ready".
	it("refuses to declare readiness when no gap is visible", () => {
		const html = renderToStaticMarkup(<PromotionGaps gaps={[]} />);
		expect(html).toContain("Nothing missing that we can see");
		expect(html).toContain("never grants one by itself");
	});

	it("lists the observed gaps and counts them", () => {
		const html = renderToStaticMarkup(
			<PromotionGaps
				gaps={["Assign a role track.", "No active entrustment."]}
			/>,
		);
		expect(html).toContain("2 things needed to earn more");
		expect(html).toContain("Assign a role track.");
	});
});

describe("EntrustmentsEmpty", () => {
	it("says a title authorizes nothing by itself", () => {
		expect(renderToStaticMarkup(<EntrustmentsEmpty />)).toContain(
			"does not let this tedi do anything by itself",
		);
	});
});

describe("EarnedAuthorityPanel", () => {
	it("renders stage, scope, experience, and gaps together", () => {
		const html = renderToStaticMarkup(
			<EarnedAuthorityPanel profile={profile()} />,
		);
		expect(html).toContain("Operator");
		expect(html).toContain("Revenue analyst");
		expect(html).toContain("Publish the weekly revenue summary");
		expect(html).toContain("Nothing missing that we can see");
		expect(html).toContain('aria-label="Track record summary"');
		expect(html).toContain('data-slot="metric-grid"');
		expect(html.match(/data-slot="metric-item"/g)).toHaveLength(4);
		expect(html).not.toContain("grid-cols-2 gap-2 sm:grid-cols-4");
	});

	it("says the yield is unmeasured rather than printing a zero rate", () => {
		const html = renderToStaticMarkup(
			<EarnedAuthorityPanel profile={profile()} />,
		);
		expect(html).toContain("Not measured yet");
	});
});

// ---------------------------------------------------------------------------
// Section component
// ---------------------------------------------------------------------------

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

describe("TediAuthority", () => {
	it("reads the canonical delegation profile by tedi id", async () => {
		renderSection();
		await flush();
		expect(delegationApi.getProfile).toHaveBeenCalledWith(
			{ tediId: TEDI_ID },
			// The contract-derived option forwards TanStack Query's AbortSignal.
			expect.objectContaining({ signal: expect.any(AbortSignal) }),
		);
	});

	it("shows runtime app tool availability and reasons for this tedi", async () => {
		appGatingApi.runtimeTools.mockResolvedValue([
			{
				name: "read_file",
				description: "Read a file.",
				inputSchema: {},
				available: true,
			},
			{
				name: "write_file",
				description: "Write a file.",
				inputSchema: {},
				available: false,
				unavailableReason: "The connector needs write access.",
			},
			{
				name: "archive_file",
				description: "Archive a file.",
				inputSchema: {},
				available: false,
			},
		]);
		const { container } = renderSection();
		await flush();

		expect(appGatingApi.runtimeTools).toHaveBeenCalledWith(
			{ tediId: TEDI_ID },
			expect.objectContaining({ signal: expect.any(AbortSignal) }),
		);
		const rows = Array.from(container.querySelectorAll("li"));
		const read = rows.find((row) => row.textContent?.includes("read_file"));
		const write = rows.find((row) => row.textContent?.includes("write_file"));
		const archive = rows.find((row) =>
			row.textContent?.includes("archive_file"),
		);
		expect(read?.querySelector('[data-slot="badge"]')?.textContent).toBe(
			"Available",
		);
		expect(write?.querySelector('[data-slot="badge"]')?.textContent).toBe(
			"Unavailable",
		);
		expect(write?.textContent).toContain("The connector needs write access.");
		expect(archive?.querySelector('[data-slot="badge"]')?.textContent).toBe(
			"Unavailable",
		);
		expect(archive?.textContent).toContain(
			"The app’s eligibility check did not include this tool.",
		);
	});

	it("shows a runtime tools read failure without hiding the track record", async () => {
		appGatingApi.runtimeTools.mockRejectedValue(
			new Error("Service unavailable"),
		);
		const { container } = renderSection();
		await flush();

		expect(container.textContent).toContain(
			"Runtime app tools could not be loaded",
		);
		expect(container.textContent).not.toContain("No runtime app tools found");
		expect(container.textContent).toContain("Earned permissions, by task");
	});

	it("never reaches a governing verb from this read surface", async () => {
		renderSection();
		await flush();
		expect(delegationApi.grantEntrustment).not.toHaveBeenCalled();
		expect(delegationApi.restrictEntrustment).not.toHaveBeenCalled();
		expect(delegationApi.revokeEntrustment).not.toHaveBeenCalled();
		expect(delegationApi.recordPromotionDecision).not.toHaveBeenCalled();
	});

	it("renders the earned-authority evidence", async () => {
		const { container } = renderSection();
		await flush();
		expect(
			container.querySelector('[data-slot="page-section"]'),
		).not.toBeNull();
		expect(
			container.querySelector('[data-slot="section-header"]'),
		).not.toBeNull();
		expect(container.textContent).toContain(
			"The checked work behind earned permissions",
		);
		expect(container.textContent).toContain("Revenue analyst");
		expect(container.textContent).toContain("Earned permissions, by task");
	});

	// A refused read is an authorization state, not an outage — and it must
	// never render as "no authority", which is a different, false claim.
	it("distinguishes a refused read from a broken one", async () => {
		delegationApi.getProfile.mockRejectedValue(
			Object.assign(new Error("Forbidden"), { code: "FORBIDDEN" }),
		);
		const { container } = renderSection();
		await flush();
		expect(container.textContent).toContain(
			"You do not have access to this tedi's track record",
		);
		expect(container.textContent).not.toContain("No permissions earned yet");
	});

	it("surfaces a genuine failure with its message", async () => {
		delegationApi.getProfile.mockRejectedValue(new Error("D1 unavailable"));
		const { container } = renderSection();
		await flush();
		expect(container.textContent).toContain(
			"The track record could not be loaded",
		);
		expect(container.textContent).toContain("D1 unavailable");
	});
	it("keeps a cold pending profile unknown", async () => {
		delegationApi.getProfile.mockReturnValue(new Promise(() => {}));
		const { container } = renderSection();
		await flush();
		expect(container.textContent).not.toContain("No permissions earned yet");
		expect(
			container.querySelector('[aria-label="Track record summary"]'),
		).toBeNull();
		expect(
			container.querySelector('[aria-label="Loading track record"]'),
		).not.toBeNull();
	});

	it("retries a cold failure through the same canonical read", async () => {
		delegationApi.getProfile.mockRejectedValueOnce(new Error("D1 unavailable"));
		const { container } = renderSection();
		await flush();
		expect(container.textContent).not.toContain("No permissions earned yet");
		const retry = Array.from(container.querySelectorAll("button")).find(
			(button) => button.textContent === "Retry",
		);
		expect(retry).toBeDefined();
		act(() => retry?.click());
		await flush();
		expect(delegationApi.getProfile).toHaveBeenCalledTimes(2);
		expect(container.textContent).toContain("Revenue analyst");
	});

	it.each(["FORBIDDEN", "UNAUTHORIZED", "outage"])(
		"withholds the cached panel after a %s refresh, then recovers",
		async (code) => {
			const { container, client } = renderSection();
			await flush();
			expect(container.textContent).toContain("Revenue analyst");
			delegationApi.getProfile.mockRejectedValueOnce(
				Object.assign(new Error("Refresh failed"), { code }),
			);
			await act(async () => {
				await client.refetchQueries(
					earnedDelegationProfileQueryOptions(TEDI_ID),
				);
			});
			await flush();
			expect(
				client.getQueryData(
					earnedDelegationProfileQueryOptions(TEDI_ID).queryKey,
				),
			).toEqual(profile());
			expect(
				container.querySelector('[aria-label="Track record summary"]'),
			).toBeNull();
			expect(container.textContent).not.toContain("Revenue analyst");
			expect(container.textContent).not.toContain("No permissions earned yet");
			expect(container.textContent).toContain(
				code === "outage"
					? "Earlier results are hidden"
					: "You do not have access",
			);
			let resolve!: (value: DelegationProfile) => void;
			delegationApi.getProfile.mockImplementationOnce(
				() =>
					new Promise<DelegationProfile>((done) => {
						resolve = done;
					}),
			);
			const retry = Array.from(container.querySelectorAll("button")).find(
				(button) => button.textContent === "Retry",
			);
			expect(retry?.textContent).toBe("Retry");
			act(() => retry?.click());
			await flush();
			expect(retry?.disabled).toBe(true);
			expect(container.textContent).not.toContain("Revenue analyst");
			await act(async () => resolve(profile({ entrustments: [] })));
			await flush();
			expect(container.textContent).toContain("No permissions earned yet");
			expect(container.textContent).not.toContain("Earlier results are hidden");
			expect(container.textContent).not.toContain("You do not have access");
			expect(delegationApi.getProfile).toHaveBeenCalledTimes(3);
			for (const verb of [
				"grantEntrustment",
				"restrictEntrustment",
				"revokeEntrustment",
				"recordPromotionDecision",
			] as const) {
				expect(delegationApi[verb]).not.toHaveBeenCalled();
			}
		},
	);

	it("lets an owner switch a permission and shows others a read-only list", async () => {
		const permission = (
			id: string,
			name: string,
			state: Record<string, unknown>,
		) => ({
			activity: {
				id,
				key: id,
				name,
				description: null,
				taskFamily: "support",
				riskLevel: "medium",
				maximumLevel: "autonomous",
			},
			enabled: false,
			source: null,
			level: null,
			earned: null,
			ownerSetting: null,
			...state,
		});
		delegationApi.listPermissions.mockResolvedValue({
			tediId: TEDI_ID,
			permissions: [
				permission("a1", "Review changes", {
					enabled: true,
					source: "earned",
					level: "execute_reviewed",
				}),
				permission("a2", "Send replies", {
					enabled: true,
					source: "granted",
					level: "autonomous",
				}),
				permission("a3", "Issue refunds", {}),
			],
		});
		delegationApi.setPermission.mockResolvedValue(
			permission("a3", "Issue refunds", { enabled: true, source: "granted" }),
		);

		const owner = renderSection().container;
		await flush();
		expect(owner.textContent).toContain("Review changesEarned");
		expect(owner.textContent).toContain("Send repliesGranted by owner");
		expect(owner.textContent).toContain("Issue refundsOff, not earned yet");
		await act(async () => {
			owner
				.querySelector<HTMLElement>('[aria-label="Issue refunds for CTO Tedi"]')
				?.click();
		});
		await flush();
		expect(delegationApi.setPermission).toHaveBeenCalledWith({
			tediId: TEDI_ID,
			activityId: "a3",
			enabled: true,
		});

		viewer.role = "admin";
		const admin = renderSection().container;
		await flush();
		expect(admin.textContent).toContain("Only an owner can turn one on or off");
		expect(
			admin.querySelector('[aria-label="Issue refunds for CTO Tedi"]'),
		).toBeNull();
	});

	it("ignores a delayed previous tedi response after switching", async () => {
		let resolvePrevious!: (value: DelegationProfile) => void;
		delegationApi.getProfile.mockImplementationOnce(
			() =>
				new Promise<DelegationProfile>((done) => {
					resolvePrevious = done;
				}),
		);
		const { container, render } = renderSection();
		const nextId = "22222222-2222-4222-8222-222222222222";
		delegationApi.getProfile.mockResolvedValueOnce(
			profile({ tediId: nextId, activeRole: null, entrustments: [] }),
		);
		render(nextId);
		await flush();
		await act(async () => resolvePrevious(profile()));
		await flush();
		expect(container.textContent).toContain("Not assigned");
		expect(container.textContent).toContain("No permissions earned yet");
		expect(container.textContent).not.toContain("Revenue analyst");
		expect(delegationApi.getProfile).toHaveBeenLastCalledWith(
			{ tediId: nextId },
			expect.objectContaining({ signal: expect.any(AbortSignal) }),
		);
	});
});

// ---------------------------------------------------------------------------
// Policy history
// ---------------------------------------------------------------------------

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

const byLabel = (label: string) =>
	document.querySelector<HTMLElement>(`[aria-label="${label}"]`);
const buttonNamed = (root: ParentNode, name: string) =>
	Array.from(root.querySelectorAll("button")).find(
		(button) => button.textContent === name,
	);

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
		delegationApi.listActivities.mockResolvedValue({
			activities: [activity("Publish the weekly revenue summary")],
			nextCursor: null,
		});
		delegationApi.decideDecision.mockResolvedValue({});
		const { container } = renderSection();
		await flush();
		expect(container.textContent).toContain("Proposed by proposer-agent");
		expect(container.textContent).toContain(
			"Publish the weekly revenue summary",
		);
		await act(async () => {
			approve(container)?.click();
		});
		await flush();
		expect(delegationApi.decideDecision).toHaveBeenCalledWith({
			decisionId: DECISION_ID,
			approved: true,
		});
	});

	it("hides the decide buttons from a viewer without authority", async () => {
		viewer.role = "member";
		delegationApi.listDecisions.mockResolvedValue({
			decisions: [pendingDecision],
			nextCursor: null,
		});
		const { container } = renderSection();
		await flush();
		expect(container.textContent).toContain("Proposed by proposer-agent");
		expect(approve(container)).toBeUndefined();
	});
});

describe("TediAuthority recent changes", () => {
	const auditEvent = (
		id: string,
		action: string,
		actor: { actorType: string; actorId: string },
		metadata: Record<string, unknown>,
	) => ({
		id,
		organizationId: "org_1",
		...actor,
		action,
		resourceType: "tedi",
		resourceId: TEDI_ID,
		metadata,
		ipAddress: null,
		userAgent: null,
		timestamp: T,
	});

	it("lists permission toggles and policy pins with who and when", async () => {
		const opsTedi = "33333333-3333-4333-8333-333333333333";
		tedisApi.list.mockResolvedValue({
			data: [{ id: opsTedi, name: "ops", displayName: "Ops Tedi" }],
		});
		auditApi.getByResource.mockResolvedValue({
			data: [
				auditEvent(
					"e1",
					"tedi.permission.turned_off",
					{ actorType: "user", actorId: "22222222-aaaa" },
					{ activityName: "Issue refunds" },
				),
				auditEvent(
					"e2",
					"tedi.policy_pack.pinned",
					{ actorType: "tedi", actorId: opsTedi },
					{ version: 4, changeReason: "Tighter refunds" },
				),
			],
		});
		const { container } = renderSection();
		await flush();
		// Only change actions are read, so frequent reads cannot crowd them out.
		expect(auditApi.getByResource).toHaveBeenCalledWith(
			expect.objectContaining({
				resourceType: "tedi",
				resourceId: TEDI_ID,
				actions: expect.arrayContaining([
					"tedi.permission.turned_on",
					"tedi.permission.turned_off",
					"tedi.policy_pack.pinned",
				]),
			}),
			expect.anything(),
		);
		const rows = container.querySelectorAll("[data-change-action]");
		expect(rows).toHaveLength(2);
		expect(rows[0]?.textContent).toContain(
			"Turned off the permission “Issue refunds”",
		);
		expect(rows[0]?.textContent).toContain("Member 22222222");
		expect(rows[0]?.querySelector("time")?.getAttribute("dateTime")).toBe(T);
		expect(rows[1]?.textContent).toContain(
			"Pinned policy pack version 4 — Tighter refunds",
		);
		expect(rows[1]?.textContent).toContain("Ops Tedi");
	});

	it("tells a member without audit access why, instead of failing", async () => {
		auditApi.getByResource.mockRejectedValue(
			Object.assign(new Error("Forbidden"), { code: "FORBIDDEN" }),
		);
		const { container } = renderSection();
		await flush();
		expect(container.querySelector("[data-access-note]")).not.toBeNull();
		expect(container.textContent).toContain(
			"You need permission to read the audit log",
		);
		expect(container.textContent).not.toContain(
			"Recent changes could not be loaded",
		);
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

	it("shows an empty state for a tedi with no policy pack", async () => {
		tedisApi.get.mockResolvedValue({
			id: TEDI_ID,
			displayName: "CTO Tedi",
			policyPackId: null,
		});
		const { container } = renderSection();
		await flush();
		expect(container.textContent).toContain("No policy pack");
		expect(controlPlaneApi.listPolicyPackRevisions).not.toHaveBeenCalled();
	});

	it("lists the revisions of the tedi's pinned policy pack", async () => {
		const { container } = renderSection();
		await flush();
		expect(controlPlaneApi.listPolicyPackRevisions).toHaveBeenCalledWith(
			{ id: v3.id },
			expect.objectContaining({ signal: expect.any(AbortSignal) }),
		);
		const rows = container.querySelectorAll("[data-revision-id]");
		expect(
			Array.from(rows, (row) => row.getAttribute("data-revision-id")),
		).toEqual([v3.id, v2.id, v1.id]);
		expect(rows[0]?.textContent).toContain("Version 3");
		expect(rows[0]?.textContent).toContain("In use by CTO Tedi");
		expect(rows[2]?.textContent).toContain("Change 1");
		// Without settings:manage the rollback route refuses, so no button.
		expect(buttonNamed(container, "Restore")).toBeUndefined();
		expect(container.textContent).toContain(
			"Only an owner or admin can restore an older version.",
		);
	});

	it("shows a refused history read as an access state", async () => {
		controlPlaneApi.listPolicyPackRevisions.mockRejectedValue(
			Object.assign(new Error("Forbidden"), { code: "FORBIDDEN" }),
		);
		const { container } = renderSection();
		await flush();
		expect(container.textContent).toContain(
			"Only an owner or admin can see this tedi's policy history",
		);
	});

	it("diffs two ticked revisions from older to newer", async () => {
		const { container } = renderSection();
		await flush();
		await act(async () => byLabel("Compare version 3")?.click());
		await act(async () => byLabel("Compare version 1")?.click());
		await flush();
		expect(controlPlaneApi.diffPolicyPackRevisions).toHaveBeenCalledWith(
			{ id: v1.id, otherId: v3.id },
			expect.objectContaining({ signal: expect.any(AbortSignal) }),
		);
		const diff = byLabel("Changes from version 1 to version 3");
		expect(diff?.textContent).toContain("Changedrefunds1 → 3");
		expect(diff?.textContent).toContain('AddedescalateNow "manager"');
	});

	it("restores an older revision for an admin after confirming the changes", async () => {
		viewer.role = "admin";
		viewer.permissions = ["settings:manage"];
		const v4 = PACK(4, { rollbackOfRevisionId: v1.id });
		controlPlaneApi.rollbackPolicyPackRevision
			.mockRejectedValueOnce(
				Object.assign(
					new Error("The definition head or tedi pin changed concurrently"),
					{
						code: "CONFLICT",
					},
				),
			)
			.mockResolvedValueOnce(v4);
		const { container } = renderSection();
		await flush();
		const row = container.querySelector(`[data-revision-id="${v1.id}"]`);
		// Only older revisions than the pin can be restored.
		expect(
			buttonNamed(
				container.querySelector(`[data-revision-id="${v3.id}"]`)!,
				"Restore",
			),
		).toBeUndefined();
		await act(async () => buttonNamed(row!, "Restore")?.click());
		await flush();
		const dialog = document.querySelector('[role="alertdialog"]');
		expect(dialog?.textContent).toContain("Restore version 1 for CTO Tedi?");
		expect(dialog?.textContent).toContain("new version 4");
		expect(controlPlaneApi.diffPolicyPackRevisions).toHaveBeenCalledWith(
			{ id: v3.id, otherId: v1.id },
			expect.anything(),
		);
		expect(dialog?.textContent).toContain("Changedrefunds1 → 3");

		await act(async () => buttonNamed(dialog!, "Restore")?.click());
		await flush();
		expect(controlPlaneApi.rollbackPolicyPackRevision).toHaveBeenCalledWith({
			id: v3.id,
			targetRevisionId: v1.id,
			tediId: TEDI_ID,
			expectedVersion: 3,
			changeSummary: "Restored version 1 for CTO Tedi",
		});
		expect(
			document.querySelector('[role="alertdialog"] [role="alert"]')
				?.textContent,
		).toContain("changed concurrently");

		tedisApi.get.mockResolvedValue({
			id: TEDI_ID,
			displayName: "CTO Tedi",
			policyPackId: v4.id,
		});
		controlPlaneApi.listPolicyPackRevisions.mockResolvedValue({
			data: [v4, v3, v2, v1],
		});
		await act(async () => buttonNamed(document.body, "Try again")?.click());
		await flush();
		expect(controlPlaneApi.rollbackPolicyPackRevision).toHaveBeenCalledTimes(2);
		expect(container.textContent).toContain(
			"Restored as version 4. CTO Tedi now uses it.",
		);
		const restoredRow = container.querySelector(
			`[data-revision-id="${v4.id}"]`,
		);
		expect(restoredRow?.textContent).toContain("In use by CTO Tedi");
		expect(restoredRow?.textContent).toContain("Restored from version 1");
	});

	it("keeps a shared Tedix policy pack read-only for an admin", async () => {
		viewer.permissions = ["settings:manage"];
		const shared = [
			PACK(2, { scope: "system", organizationId: null }),
			PACK(1, { scope: "system", organizationId: null }),
		];
		tedisApi.get.mockResolvedValue({
			id: TEDI_ID,
			displayName: "CTO Tedi",
			policyPackId: shared[0]?.id,
		});
		controlPlaneApi.listPolicyPackRevisions.mockResolvedValue({ data: shared });
		const { container } = renderSection();
		await flush();
		expect(container.textContent).toContain("Version 1");
		expect(buttonNamed(container, "Restore")).toBeUndefined();
		expect(container.textContent).toContain("only Tedix can change it");
	});
});
