import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { DelegationProfile } from "@tedix/api-contract/contracts/earned-delegation";
import type { PolicyPack } from "@tedix/api-contract/schemas/control-plane";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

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
const rulesApi = vi.hoisted(() => ({ list: vi.fn() }));
const auditApi = vi.hoisted(() => ({ getByResource: vi.fn() }));
const controlPlaneApi = vi.hoisted(() => ({
	listPolicyPackRevisions: vi.fn(),
	diffPolicyPackRevisions: vi.fn(),
	activatePolicyPackRevision: vi.fn(),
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
		rules: rulesApi,
		controlPlane: controlPlaneApi,
		audit: auditApi,
	},
}));
vi.mock("@/lib/use-os-preferences", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/use-os-preferences")>()),
	useOsOperationalContext: () => ({
		data: {
			organization: { id: ORGANIZATION_ID },
			authority: { role: viewer.role, permissions: viewer.permissions },
		},
	}),
}));

import { PolicyPackRevisions } from "./admin-policy-pack-revisions";
import { osQuery } from "@/lib/os-query-options";
import { formatMinorUnits } from "./delegation-yield-panel";
import { TediAuthority } from "./tedi-authority";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const TEDI_ID = "11111111-1111-4111-8111-111111111111";
const ORGANIZATION_ID = "aaaaaaaa-0000-4000-8000-0000000000ff";
const T = "2026-08-12T08:30:00.000Z";

const emptyProfile: DelegationProfile = {
	tediId: TEDI_ID,
	activeRole: null,
	roleHistory: [],
	validatedExperience: {
		formulaVersion: "validated-experience-v1",
		descriptiveOnly: true,
		authorityEffect: "none",
		provisional: true,
		limitations: [],
		points: 0,
		maxPoints: 3000,
		validatedUnits: 0,
		uncappedUnits: 0,
		creditedOpportunities: 0,
		negativeOpportunities: 0,
		maximumPolicyViolationSeverity: 0,
		standing: "clear",
		observationsEvaluated: 0,
		truncated: false,
		saturated: false,
		lastValidatedAt: null,
		taskFamilies: [],
	},
	delegationYield: {
		metric: "verified_value_per_owner_review_hour",
		authorityEffect: "none",
		measurementStatus: "partial",
		provisional: true,
		coverage: "observed_issued_work_items_only",
		observedOpportunities: 0,
		issuedOpportunities: 0,
		reviewedOpportunities: 0,
		valueCertifiedOpportunities: 0,
		ownerReviewMinutes: 0,
		valueByCurrency: [],
		costByCurrency: [],
		truncated: false,
		limitations: [],
	},
	entrustments: [],
	ownerGrants: [],
};

it("formats spend in the currency's own minor-unit scale", () => {
	expect(formatMinorUnits(250_000, "USD")).toContain("2,500");
	// JPY has no minor unit — a blind /100 would understate it 100x.
	expect(formatMinorUnits(2500, "JPY")).toContain("2,500");
});

let cleanup: (() => void) | undefined;

async function renderPanel(panel = () => <TediAuthority tediId={TEDI_ID} />) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	const render = () =>
		act(async () => {
			root.render(
				<QueryClientProvider client={client}>{panel()}</QueryClientProvider>,
			);
		});
	cleanup = () => {
		act(() => root.unmount());
		client.clear();
		container.remove();
	};
	await render();
	await flush();
	return { container, render, client };
}

async function flush() {
	await act(async () => {
		for (let tick = 0; tick < 5; tick += 1) {
			await new Promise((resolve) => setTimeout(resolve, 0));
		}
	});
}

beforeEach(() => {
	vi.resetAllMocks();
	rulesApi.list.mockResolvedValue({ rules: [], nextOffset: null });
	appGatingApi.runtimeTools.mockResolvedValue([]);
	delegationApi.getProfile.mockResolvedValue(emptyProfile);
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
	tedisApi.list.mockResolvedValue({ data: [] });
	auditApi.getByResource.mockResolvedValue({ data: [] });
	viewer.role = "member";
	viewer.permissions = [];
});

afterEach(() => {
	cleanup?.();
	cleanup = undefined;
});

it("shows current team wording and picks up a newly approved rule", async () => {
	const current = {
		id: "one",
		text: "Keep receipts",
		proposal: { text: "Proposed replacement" },
	};
	const held = { id: "two", text: "Held wording", held: true };
	rulesApi.list.mockResolvedValue({ rules: [current, held], nextOffset: null });
	const { container, client } = await renderPanel();
	await vi.waitFor(() => expect(container.textContent).toContain(current.text));
	expect(rulesApi.list.mock.calls[0]?.[0]).toMatchObject({
		scope: "organization",
		state: "active",
	});
	expect(container.textContent).not.toContain(held.text);
	expect(container.textContent).not.toContain(current.proposal.text);
	expect(container.querySelector('a[href="/brain?tab=rules"]')).not.toBeNull();
	rulesApi.list.mockResolvedValue({
		rules: [current, { id: "three", text: "Check the receipt date" }],
		nextOffset: null,
	});
	await act(() =>
		client.invalidateQueries({ queryKey: osQuery.rules.list.key() }),
	);
	await vi.waitFor(() =>
		expect(container.textContent).toContain("Check the receipt date"),
	);
});

const policyRevision = (version: number): PolicyPack => ({
	id: `00000000-0000-4000-8000-00000000000${version}`,
	organizationId: ORGANIZATION_ID,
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
});

const buttonNamed = (root: ParentNode | null, name: string) =>
	Array.from(root?.querySelectorAll("button") ?? []).find(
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
	const { container } = await renderPanel();

	const summary = container.querySelector(
		`[data-change-action="${action}"] > :first-child`,
	);
	expect(summary?.textContent).toMatch(/^Changed\b/);
});

it.each([
	{ button: "Approve", approved: true },
	{ button: "Reject", approved: false },
])(
	"lets the owner choose $button on a proposal that a member can only read",
	async ({ button, approved }) => {
		const decision = {
			id: "bbbbbbbb-0000-4000-8000-000000000001",
			kind: "grant_entrustment",
			status: "proposed",
			tediId: TEDI_ID,
			proposedById: "proposer-agent",
			toEntrustmentLevel: "execute_reviewed",
			proposalExpiresAt: "2026-09-12T08:30:00.000Z",
			evidenceRefs: ["evidence://one"],
		};
		delegationApi.listDecisions.mockResolvedValue({
			decisions: [decision],
			nextCursor: null,
		});
		delegationApi.decideDecision.mockResolvedValue({});
		const { container, render } = await renderPanel();

		const proposal = () =>
			container
				.querySelector(`time[datetime="${decision.proposalExpiresAt}"]`)
				?.closest("li") ?? null;
		await act(async () => buttonNamed(proposal(), "Advanced")?.click());
		expect(proposal()?.textContent).toContain(decision.proposedById);
		expect(buttonNamed(container, "Approve")).toBeUndefined();
		expect(buttonNamed(container, "Reject")).toBeUndefined();

		viewer.role = "owner";
		await render();
		await act(async () => buttonNamed(proposal(), button)?.click());
		expect(delegationApi.decideDecision).toHaveBeenCalledExactlyOnceWith({
			decisionId: decision.id,
			approved,
		});
	},
);

it("requires settings access and confirmation to restore the selected revision", async () => {
	const target = policyRevision(1);
	const pinned = policyRevision(3);
	tedisApi.get.mockResolvedValue({
		id: TEDI_ID,
		displayName: "CTO Tedi",
		policyPackId: pinned.id,
	});
	controlPlaneApi.listPolicyPackRevisions.mockResolvedValue({
		data: [pinned, policyRevision(2), target],
	});
	controlPlaneApi.diffPolicyPackRevisions.mockResolvedValue({
		fromRevisionId: pinned.id,
		toRevisionId: target.id,
		changes: [{ path: "$.refunds", kind: "changed", before: 3, after: 1 }],
	});
	controlPlaneApi.rollbackPolicyPackRevision.mockResolvedValue({
		...policyRevision(4),
		rollbackOfRevisionId: target.id,
	});
	const { container, render } = await renderPanel();
	const row = container.querySelector(`[data-revision-id="${target.id}"]`);
	expect(row).not.toBeNull();
	expect(buttonNamed(container, "Restore")).toBeUndefined();

	viewer.role = "admin";
	viewer.permissions = ["settings:manage"];
	await render();
	await act(async () => buttonNamed(row, "Restore")?.click());
	expect(controlPlaneApi.rollbackPolicyPackRevision).not.toHaveBeenCalled();

	const dialog = document.querySelector('[role="alertdialog"]');
	await act(async () => buttonNamed(dialog, "Restore these rules")?.click());
	expect(
		controlPlaneApi.rollbackPolicyPackRevision,
	).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({
			id: pinned.id,
			targetRevisionId: target.id,
			tediId: TEDI_ID,
			expectedVersion: pinned.version,
		}),
	);
});

it("counts and can activate a tedi beyond the first roster page", async () => {
	const pinned = policyRevision(1);
	const target = policyRevision(2);
	const tedis = Array.from({ length: 101 }, (_, index) => ({
		id: `tedi-${index + 1}`,
		name: `Tedi ${index + 1}`,
		policyPackId: pinned.id,
	}));
	tedisApi.list.mockImplementation(async ({ offset, limit }) => ({
		data: tedis.slice(offset, offset + limit),
		pagination: { offset, limit, hasMore: offset + limit < tedis.length },
	}));
	controlPlaneApi.listPolicyPackRevisions.mockResolvedValue({
		data: [target, pinned],
	});
	controlPlaneApi.activatePolicyPackRevision.mockResolvedValue({
		reconciled: true,
		error: null,
	});

	const { container } = await renderPanel(() => (
		<PolicyPackRevisions pack={target} />
	));
	await vi.waitFor(() => {
		expect(container.textContent).toContain("In use by 101 tedis");
	});

	await act(async () => buttonNamed(container, "Use for a tedi")?.click());
	const dialog = document.querySelector('[role="alertdialog"]');
	const lastOption = Array.from(
		dialog?.querySelectorAll<HTMLElement>('[role="radio"]') ?? [],
	).find((radio) => radio.closest("label")?.textContent === "Tedi 101");
	expect(lastOption).toBeDefined();
	await act(async () => lastOption?.click());
	await act(async () => buttonNamed(dialog, "Use this version")?.click());

	expect(
		controlPlaneApi.activatePolicyPackRevision,
	).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({
			id: target.id,
			tediId: "tedi-101",
			expectedRevisionId: pinned.id,
		}),
	);
});
