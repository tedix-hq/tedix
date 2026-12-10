import type { WorkItem } from "@tedix/api-contract/schemas/work-items";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";
import {
	operationalContextQueryOptions,
	workItemDetailQueryOptions,
	workItemAttemptsQueryOptions,
	workItemEvidenceQueryOptions,
	workItemEventsQueryOptions,
	workItemReadinessQueryOptions,
	workItemRoutingModeQueryOptions,
	workItemRunStepsQueryOptions,
	membersListQueryOptions,
	tediRosterQueryOptions,
	workExternalPrincipalsQueryOptions,
} from "@/lib/os-query-options";
import {
	EvidenceReference,
	EvidencePreviewResult,
	compactEvidenceUri,
	ProjectBrief,
	ProjectSummary,
	projectProgressCopy,
	WorkItemStatusSummary,
	WorkItemPage,
	WorkRecordedOutcome,
	WorkAttemptActivity,
	recordedSettlementCommits,
	WorkItemInspectorPage,
	WorkItemReadOnlyLedgers,
	workAttemptSessionLabel,
	WorkItemsTable,
	workOwnerName,
	workOwnerTitle,
	evidenceTrustLabel,
} from "./work-factory-pages";

/** Seeds the accountable-name reads so a mounted page never reaches the network. */
function seedPrincipalNames(client: QueryClient, orgId: string) {
	client.setQueryData<unknown>(tediRosterQueryOptions(100).queryKey, {
		data: [],
	});
	client.setQueryData<unknown>(
		membersListQueryOptions({ organizationId: orgId, limit: 100, offset: 0 })
			.queryKey,
		{ data: [] },
	);
	client.setQueryData<unknown>(
		workExternalPrincipalsQueryOptions(orgId).queryKey,
		[],
	);
}

const ITEM_ID = "11111111-1111-4111-8111-111111111111";

const item: WorkItem = {
	id: ITEM_ID,
	orgId: "22222222-2222-4222-8222-222222222222",
	title: "Verify the customer export",
	description: null,
	disposition: "accepted",
	workKind: "operations",
	riskLevel: "high",
	reviewPolicy: "approval",
	handedInAt: null,
	handedInAttemptId: null,
	reviewOfWorkItemId: null,
	reviewWorkItemId: null,
	reviewDueAt: null,
	reviewRound: 0,
	acceptanceContract: {
		version: 1,
		doneLooksLike: "Final provider state is verified",
	},
	requiredCapabilities: [],
	requiredAuthorities: [],
	priority: "high",
	objectiveId: null,
	workClass: "objective",
	purposeExceptionExpiresAt: null,
	projectId: null,
	parentWorkItemId: null,
	executorType: null,
	executorId: null,
	dispatchState: null,
	delegationDepth: null,
	maxAttempts: null,
	rootWorkItemId: null,
	rootGoal: null,
	budgetShareMicros: null,
	sourceSessionKey: null,
	sourceIntentId: null,
	accountableOwnerType: "user",
	accountableOwnerId: "owner-1",
	stewardType: "tedi",
	stewardId: "operator-1",
	reviewerType: "user",
	reviewerId: "reviewer-1",
	dueDate: null,
	deadline: null,
	startAt: null,
	durationDays: null,
	provenance: {},
	metadata: {},
	admissionSpecRevision: "fixture-revision-1",
	createdAt: "2026-08-20T00:00:00.000Z",
	updatedAt: null,
	acceptedAt: "2026-08-20T00:01:00.000Z",
	completedAt: null,
	cancelledAt: null,
	landedAt: null,
	version: 1,
};

describe("Work factory queue", () => {
	it("labels governed, legacy, external, and unavailable evidence honestly", () => {
		expect(
			evidenceTrustLabel({
				kind: "artifact",
				status: "available",
				bundleDigestKind: "manifest",
			}),
		).toContain("manifest digest");
		expect(
			evidenceTrustLabel({ kind: "artifact", status: "unverified_legacy" }),
		).toBe("Unverified legacy");
		expect(
			evidenceTrustLabel({ kind: "external_https", status: "unverified" }),
		).toBe("Unverified external");
		expect(
			evidenceTrustLabel({ kind: "output_revision", status: "unavailable" }),
		).toBe("Source access unavailable");
	});
	it("keeps Work Item detail in the canonical inspector lane with list continuity", () => {
		const html = renderToStaticMarkup(
			<WorkItemInspectorPage>
				<div>Inspector content</div>
			</WorkItemInspectorPage>,
		);

		expect(html).toContain("max-w-5xl");
		expect(html).toContain('href="/work?tab=planned"');
		expect(html).toContain("All work");
	});

	it.each([
		{ activeStep: null, verdict: "pass", label: "Passed" },
		{ activeStep: "fix", verdict: "fail", label: "Failed" },
		{ activeStep: "check", verdict: "fail", label: "Pending" },
	] as const)(
		"shows $label for the Check when the active step is $activeStep",
		({ activeStep, verdict, label }) => {
			const checkId = "33333333-3333-4333-8333-333333333333";
			const nextStepId = "44444444-4444-4444-8444-444444444444";
			const check = {
				...item,
				id: checkId,
				title: "Check the export",
				reviewOfWorkItemId: item.id,
				metadata: { reviewStep: "check" },
			};
			const nextTitle =
				activeStep === "fix" ? "Fix the export" : "Recheck the export";
			const client = new QueryClient();
			seedPrincipalNames(client, item.orgId);
			const detail = {
				project: null,
				epics: [],
				comments: [],
				evidence: [],
				evidenceNextCursor: null,
			};
			client.setQueryData(workItemDetailQueryOptions(item.id).queryKey, {
				...detail,
				workItem: {
					...item,
					disposition: activeStep ? "accepted" : "completed",
					reviewWorkItemId: activeStep ? nextStepId : null,
					metadata: {
						reviewLastVerdict: { checkWorkItemId: checkId, verdict },
					},
				},
			});
			client.setQueryData(workItemDetailQueryOptions(checkId).queryKey, {
				...detail,
				workItem: check,
			});
			client.setQueryData(workItemDetailQueryOptions(nextStepId).queryKey, {
				...detail,
				workItem: {
					...check,
					id: nextStepId,
					title: nextTitle,
					metadata: { reviewStep: activeStep },
				},
			});
			client.setQueryData(workItemAttemptsQueryOptions(nextStepId).queryKey, {
				data: [],
				nextCursor: null,
			});
			const html = renderToStaticMarkup(
				<QueryClientProvider client={client}>
					<WorkItemPage itemId={item.id} />
				</QueryClientProvider>,
			);
			const doc = new DOMParser().parseFromString(html, "text/html");
			const expectedId = activeStep === "check" ? nextStepId : checkId;
			const link = doc.querySelector(`a[href="/work/items/${expectedId}"]`);
			expect(link?.textContent).toBe(
				activeStep === "check" ? nextTitle : check.title,
			);
			expect(link?.parentElement?.textContent).toContain(` · ${label}`);
		},
	);

	it("links every row to the stable item route on one unified stacked Kumo Table", () => {
		const html = renderToStaticMarkup(<WorkItemsTable items={[item]} />);
		const doc = new DOMParser().parseFromString(html, "text/html");
		expect(html).toContain(`href="/work/items/${ITEM_ID}"`);
		expect(doc.querySelectorAll('[aria-label="Work queue"]')).toHaveLength(1);
		expect(
			doc
				.querySelector('[data-slot="table"]')
				?.getAttribute("data-mobile-layout"),
		).toBe("stacked");
		const headers = [...doc.querySelectorAll("th")];
		expect(headers).toHaveLength(6);
		for (const header of headers)
			expect(header.getAttribute("scope")).toBe("col");
	});

	it("renders row titles as records, not as a page of hyperlinks", () => {
		const html = renderToStaticMarkup(<WorkItemsTable items={[item]} />);

		// Still a real anchor: keyboard, middle-click, copy-link-address.
		expect(html).toContain(`<a href="/work/items/${ITEM_ID}"`);
		// Console treatment: surrounding foreground, no resting underline.
		expect(html).toContain("text-current");
		expect(html).not.toContain("text-kumo-link");
		expect(html).toContain("no-underline!");
		// The affordance survives: hover underline plus a visible focus ring.
		expect(html).toContain("hover:underline!");
		expect(html).toContain("focus-visible:ring-kumo-focus");
	});

	it("keeps mobile outcome metadata readable without dual DOM or a Full title collapsible", () => {
		const html = renderToStaticMarkup(<WorkItemsTable items={[item]} />);

		expect(html).toContain('aria-label="Work queue"');
		expect(html).toContain("Verify the customer export");
		expect(html).toContain("Owner");
		expect(html).toContain("Owner name unavailable");
		expect(html).toContain("Kind");
		expect(html).toContain("Operations");
		expect(html).toContain("Updated");
		expect(html).toContain("table-fixed sm:min-w-[44rem] xl:min-w-[54rem]");
		expect(html).toContain(
			'<span class="wrap-anywhere sm:line-clamp-2">Verify the customer export</span>',
		);
		expect(html).not.toContain("Full title");
		expect(html).toContain("py-2! whitespace-normal");
		expect(html).toContain('title="Owner: Owner name unavailable"');
	});

	it("wraps long unbroken owner names inside stacked queue rows", () => {
		const owner = "UnbreakableOwnerNameWithoutAnySpacesThatKeepsGoingAndGoing";
		const html = renderToStaticMarkup(
			<WorkItemsTable
				items={[item]}
				principalNames={new Map([["user:owner-1", owner]])}
			/>,
		);
		const doc = new DOMParser().parseFromString(html, "text/html");
		const ownerCell = doc.querySelector<HTMLTableCellElement>(
			`td[title="Owner: ${owner}"]`,
		);

		expect(ownerCell).not.toBeNull();
		expect(ownerCell?.textContent).toContain(owner);
		expect(ownerCell?.className).toContain("max-sm:break-words");
		expect(ownerCell?.querySelector("span:last-child")?.className).toContain(
			"wrap-anywhere",
		);
	});

	it("names the owner without exposing the underlying identifier", () => {
		const names = new Map([["user:owner-1", "Mira Okafor"]]);
		const html = renderToStaticMarkup(
			<WorkItemsTable items={[item]} principalNames={names} />,
		);
		expect(html).toContain(">Mira Okafor<");
		expect(html).toContain('title="Owner: Mira Okafor"');
		expect(workOwnerName("tedi", "t-1", new Map([["tedi:t-1", "Sana"]]))).toBe(
			"Sana",
		);
		expect(workOwnerName(null, "owner-1", names)).toBe("Mira Okafor");
		expect(workOwnerName("user", null)).toBe("Unassigned");
		expect(workOwnerTitle("user", "owner-1")).toBe(
			"Owner: Owner name unavailable",
		);
	});

	it("keeps row identifiers out of visible text and tooltips", () => {
		const html = renderToStaticMarkup(<WorkItemsTable items={[item]} />);
		const doc = new DOMParser().parseFromString(html, "text/html");
		expect(doc.body.textContent).not.toContain(ITEM_ID.slice(0, 8));
		expect(html).not.toContain("data-row-id");
		expect(doc.body.textContent).not.toContain("owner-1");
	});

	it("renders business disposition independently from derived readiness", () => {
		const readiness = new Map([
			[
				ITEM_ID,
				{
					status: "evaluated" as const,
					state: "dependencies_blocked",
					ready: false,
				},
			],
		]);
		const html = renderToStaticMarkup(
			<WorkItemsTable items={[item]} readiness={readiness} />,
		);
		expect(html).toContain("Accepted");
		expect(html).toContain("Dependencies blocked");
	});

	it("omits redundant disposition from admission queue presentations", () => {
		const html = renderToStaticMarkup(
			<WorkItemsTable
				items={[item]}
				readiness={
					new Map([
						[
							ITEM_ID,
							{
								status: "evaluated" as const,
								state: "evaluation_required",
								ready: false,
							},
						],
					])
				}
				showDisposition={false}
			/>,
		);

		expect(html).not.toContain(">Disposition<");
		expect(html).not.toContain(">Accepted<");
		expect(html).toContain("Evaluation required");
		expect(html).toContain("table-fixed sm:min-w-[38rem] xl:min-w-[48rem]");
	});

	it("labels readiness gates that have not been evaluated", () => {
		const html = renderToStaticMarkup(
			<WorkItemsTable
				items={[item]}
				readiness={new Map([[ITEM_ID, { status: "evaluating" as const }]])}
			/>,
		);
		expect(html).toContain("Evaluating gates");
		expect(html).not.toContain(">Ready<");
	});

	it("renders an evaluation-required result as not ready", () => {
		const html = renderToStaticMarkup(
			<WorkItemsTable
				items={[item]}
				readiness={
					new Map([
						[
							ITEM_ID,
							{
								status: "evaluated" as const,
								state: "evaluation_required",
								ready: false,
							},
						],
					])
				}
			/>,
		);
		expect(html).toContain("Evaluation required");
		expect(html).not.toContain(">Ready<");
	});
});

describe("Work project summary", () => {
	it("uses one semantic summary strip instead of nested statistic cards", () => {
		const html = renderToStaticMarkup(
			<ProjectSummary
				status="active"
				progress={{
					total: 12,
					byDisposition: {
						completed: 10,
						proposed: 1,
						cancelled: 1,
					},
					truncated: false,
				}}
				targetDate={null}
			/>,
		);

		expect(html).toContain('aria-label="Project summary"');
		expect(html).toContain('data-slot="metric-grid"');
		expect(html.match(/data-slot="metric-item"/g)).toHaveLength(2);
		expect(html).toContain("<dl");
		expect(html).toContain("10 of 11 Work items done");
		expect(html).toContain("1 not yet accepted");
		expect(html).not.toContain("Horizon");
		expect(html).not.toContain("Not recorded");
		expect(html).not.toContain('data-slot="card"');
	});

	it("shows the target date as a date only when one is set", () => {
		const html = renderToStaticMarkup(
			<ProjectSummary status="active" targetDate="2099-11-30" />,
		);
		expect(html.match(/data-slot="metric-item"/g)).toHaveLength(3);
		expect(html).toContain("Target date");
		expect(html).toMatch(/Nov[^<]*30[^<]*2099/);
		expect(html).not.toContain("Horizon");
		expect(html).not.toContain("This date has passed");
		expect(html).toContain("Unavailable");
	});

	it("flags a target date that has passed on an active project", () => {
		const html = renderToStaticMarkup(
			<ProjectSummary status="active" targetDate="2020-01-31" />,
		);
		expect(html).toContain("This date has passed");
	});

	it("offers to set a target date on an editable project with none", () => {
		const html = renderToStaticMarkup(
			<QueryClientProvider client={new QueryClient()}>
				<ProjectSummary
					status="active"
					targetDate={null}
					projectId="33333333-3333-4333-8333-000000000001"
				/>
			</QueryClientProvider>,
		);
		expect(html.match(/data-slot="metric-item"/g)).toHaveLength(3);
		expect(html).toContain("Set target date");
		expect(html).not.toContain("Not recorded");
	});

	it.each([
		[undefined, "Unavailable", undefined],
		[
			{ total: 0, byDisposition: {}, truncated: false },
			"No Work items yet",
			undefined,
		],
		[
			{
				total: 5,
				byDisposition: { completed: 3, accepted: 2 },
				truncated: true,
			},
			"At least 3 of 5 Work items done",
			"2 open",
		],
	])("describes progress in plain words", (progress, value, description) => {
		expect(projectProgressCopy(progress)).toEqual(
			description ? { value, description } : { value },
		);
	});
});

describe("Work project brief", () => {
	it("shows the description with its line breaks", () => {
		const doc = new DOMParser().parseFromString(
			renderToStaticMarkup(
				<ProjectBrief description={"First line\nSecond line"} />,
			),
			"text/html",
		);
		const brief = doc.querySelector('section[aria-label="Brief"] p');
		expect(brief?.textContent).toBe("First line\nSecond line");
		expect(brief?.className).toContain("whitespace-pre-line");
	});

	it("shows a muted hint when the brief is empty", () => {
		for (const description of [null, "   "]) {
			const html = renderToStaticMarkup(
				<ProjectBrief description={description} />,
			);
			expect(html).toContain("This project has no brief yet.");
		}
	});
});

describe("Work item status summary", () => {
	it("offers acceptance to an organization owner or admin, including for a tedi's proposal", () => {
		const cases = [
			{ ownerType: "user", ownerId: "owner-1", role: "member", accept: false },
			{ ownerType: "user", ownerId: "owner-1", role: "admin", accept: true },
			{ ownerType: "tedi", ownerId: "tedi-1", role: "owner", accept: true },
			{ ownerType: "tedi", ownerId: "tedi-1", role: "admin", accept: true },
			{ ownerType: "tedi", ownerId: "tedi-1", role: "member", accept: false },
		] as const;
		for (const { ownerType, ownerId, role, accept: expected } of cases) {
			const client = new QueryClient({
				defaultOptions: { queries: { staleTime: Infinity, retry: false } },
			});
			seedPrincipalNames(client, item.orgId);
			client.setQueryData<unknown>(
				membersListQueryOptions({
					organizationId: item.orgId,
					limit: 100,
					offset: 0,
				}).queryKey,
				{ data: [{ descopeUserId: "owner-1", name: "Mira Okafor" }] },
			);
			client.setQueryData<unknown>(tediRosterQueryOptions(100).queryKey, {
				data: [{ id: "tedi-1", name: "Rowan" }],
			});
			client.setQueryData<unknown>(operationalContextQueryOptions().queryKey, {
				authority: { role, permissions: [] },
				organization: { id: item.orgId, type: "team" },
			});
			client.setQueryData<unknown>(
				workItemDetailQueryOptions(item.id).queryKey,
				{
					workItem: {
						...item,
						disposition: "proposed",
						accountableOwnerType: ownerType,
						accountableOwnerId: ownerId,
						acceptanceContract: null,
					},
					project: null,
					comments: [],
				},
			);
			const html = renderToStaticMarkup(
				<QueryClientProvider client={client}>
					<WorkItemPage itemId={item.id} />
				</QueryClientProvider>,
			);
			const doc = new DOMParser().parseFromString(html, "text/html");
			expect(doc.body.textContent).toContain("needs to accept this");
			expect(doc.body.textContent).not.toContain("WorkSpec");
			expect(doc.body.textContent).not.toContain(item.id);
			const accept = [...doc.querySelectorAll("button")].some(
				(button) => button.textContent === "Accept",
			);
			expect({ ownerType, role, accept }).toEqual({
				ownerType,
				role,
				accept: expected,
			});
			client.clear();
		}
	});

	it("points accepted Work that waits for risk approval at the approvals queue", () => {
		const html = renderToStaticMarkup(
			<WorkItemStatusSummary
				disposition="accepted"
				accountableOwnerId={null}
				readiness={{
					state: "approval_blocked",
					ready: false,
					reasons: [{ detail: "Missing approval risk:high" }],
				}}
			/>,
		);
		const doc = new DOMParser().parseFromString(html, "text/html");
		expect(doc.body.textContent).toContain(
			"Accepted · waiting for approval before it can run",
		);
		const link = doc.querySelector(
			'a[href="/work?tab=needs-you&type=approvals"]',
		);
		expect(link?.textContent).toBe("Open approvals");
	});

	it("uses a semantic status strip instead of statistic cards", () => {
		const html = renderToStaticMarkup(
			<WorkItemStatusSummary
				disposition="accepted"
				accountableOwnerId="owner-1"
				readiness={{
					state: "dependencies_blocked",
					ready: false,
					reasons: [{ detail: "A required dependency is still active." }],
				}}
			/>,
		);

		expect(html).toContain('aria-label="Work item status"');
		expect(html).toContain("Status");
		expect(html).toContain("Waiting for the next step");
		expect(html).not.toContain("Business disposition");
		expect(html).not.toContain('data-slot="card"');
	});
});

describe("Work item routing mode", () => {
	it.each([
		{
			source: "work_item",
			mode: "economy",
			text: "Routing mode: Economy, pinned on this Work Item",
			action: "Change or remove the pin",
		},
		{
			source: "organization",
			mode: "adaptive",
			text: "Routing mode: Adaptive, set for the organization",
			action: "Change routing mode",
		},
	] as const)(
		"shows the mode and its $source source",
		({ source, mode, text, action }) => {
			const client = new QueryClient({
				defaultOptions: { queries: { staleTime: Infinity, retry: false } },
			});
			seedPrincipalNames(client, item.orgId);
			client.setQueryData<unknown>(
				workItemDetailQueryOptions(item.id).queryKey,
				{
					workItem: item,
					project: null,
					comments: [],
				},
			);
			client.setQueryData(workItemRoutingModeQueryOptions(item.id).queryKey, {
				mode,
				source,
				economySuccessFloor: 0.8,
			});
			const html = renderToStaticMarkup(
				<QueryClientProvider client={client}>
					<WorkItemPage itemId={item.id} />
				</QueryClientProvider>,
			);
			const section = new DOMParser()
				.parseFromString(html, "text/html")
				.querySelector('section[aria-label="Routing mode"]');
			expect(section?.textContent).toContain(text);
			expect(section?.textContent).toContain(action);
			expect(section?.textContent?.includes("ignores its project's pin")).toBe(
				source === "work_item",
			);
			expect(
				section?.querySelector('a[href="/account/settings/routing"]'),
			).not.toBeNull();
			client.clear();
		},
	);
});

describe("Work item running status", () => {
	it("explains progress while an Attempt is running", () => {
		const html = renderToStaticMarkup(
			<WorkItemStatusSummary
				disposition="accepted"
				accountableOwnerId="owner-1"
				attemptState="running"
				readiness={{
					state: "dependencies_blocked",
					ready: false,
					reasons: [],
				}}
			/>,
		);
		expect(html).toContain("Accepted");
		expect(html).toContain("In progress");
		expect(html).not.toContain("Waiting for the next step");
	});
});

describe("Work item read-only ledgers", () => {
	it("shows generic preview request failures without leaking raw errors", () => {
		const html = renderToStaticMarkup(
			<EvidencePreviewResult failed preview={undefined} />,
		);
		expect(html).toContain("Preview request failed");
		expect(html).toContain("Retry without changing the record");
		expect(html).not.toContain("stack");
	});

	it("labels truncated bounded previews without expanding their content", () => {
		const html = renderToStaticMarkup(
			<EvidencePreviewResult
				failed={false}
				preview={{ status: "available", text: "bounded body", truncated: true }}
			/>,
		);
		expect(html).toContain("bounded body");
		expect(html).toContain("Preview truncated at 50 KiB");
		expect(html).toContain("Open the source");
	});

	it("renders a lazy inert preview control for resolved evidence", () => {
		const html = renderToStaticMarkup(
			<QueryClientProvider client={new QueryClient()}>
				<WorkItemReadOnlyLedgers
					workItemId={ITEM_ID}
					acceptanceContract={null}
					attempts={[]}
					events={[]}
					evidence={[
						{
							id: "55555555-5555-4555-8555-555555555555",
							uri: "artifact://proof",
							label: "Proof",
							kind: "artifact",
							claimKey: "result",
							disposition: "pending",
							reference: {
								kind: "artifact",
								status: "available",
								bundleDigestKind: "bytes",
							},
						},
					]}
				/>
			</QueryClientProvider>,
		);
		expect(html).toContain("Preview record");
		expect(html).toContain("Saved artifact");
		expect(html).not.toContain("<script");
	});

	it("uses shared flat collections instead of card shells", () => {
		const machineEvidence =
			"cloudflare://example-os/versions/11111111-1111-4111-8111-111111111111?git_sha=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
		const html = renderToStaticMarkup(
			<WorkItemReadOnlyLedgers
				workItemId={item.id}
				acceptanceContract={item.acceptanceContract}
				attempts={[
					{
						id: "44444444-4444-4444-8444-444444444444",
						runtimeState: "finished",
						executorType: "tedi",
						executorId: "executor-1",
						attemptNumber: 1,
					},
				]}
				evidence={[
					{
						id: "55555555-5555-4555-8555-555555555555",
						uri: machineEvidence,
						label: "Browser proof",
						kind: "browser",
						claimKey: "readback",
						disposition: "pending",
					},
				]}
				events={[
					{
						id: "66666666-6666-4666-8666-666666666666",
						eventType: "attempt.settled",
						actorType: "external_agent",
						actorId: "executor-1",
						occurredAt: "2026-08-21T00:00:00.000Z",
					},
				]}
			/>,
		);

		expect(html.match(/data-slot="section-collection"/g)).toHaveLength(4);
		expect(html).toContain("See who worked on this task");
		expect(html).toContain("Saved records may still need to be reviewed");
		expect(html).toContain("lifecycle state is recorded here");
		expect(html).toContain("Run 1");
		expect(html).toContain("Finished");
		expect(html).toContain("Browser proof");
		expect(html).toContain(compactEvidenceUri(machineEvidence));
		expect(html).toContain(`title="${machineEvidence}"`);
		expect(html).toContain('aria-label="Copy to clipboard"');
		expect(html).toContain("Readback");
		expect(html).toContain("Attempt settled");
		expect(html).toContain("Tedi");
		expect(html).not.toContain("executor-1");
		expect(html).not.toContain('data-slot="card"');
	});

	it("retains explicit empty states", () => {
		const html = renderToStaticMarkup(
			<WorkItemReadOnlyLedgers
				workItemId={item.id}
				acceptanceContract={null}
				attempts={[]}
				evidence={[]}
				events={[]}
			/>,
		);

		expect(html).toContain("The expected result has not been described yet.");
		expect(html).toContain("No runs on this page.");
		expect(html).toContain("No lifecycle events recorded.");
	});
});

describe("Work evidence links", () => {
	it("keeps short references intact and middle-truncates long machine refs", () => {
		expect(compactEvidenceUri("artifact://receipt/1")).toBe(
			"artifact://receipt/1",
		);
		const uri = `deployment://${"a".repeat(80)}/receipt`;
		const compact = compactEvidenceUri(uri);
		expect(compact).toHaveLength(50);
		expect(compact).toContain("…");
		expect(compact.startsWith("deployment://")).toBe(true);
		expect(compact.endsWith("aaaaaa/receipt")).toBe(true);
	});

	it("links explicit HTTPS evidence", () => {
		const html = renderToStaticMarkup(
			<EvidenceReference
				uri="https://evidence.example/report"
				label="Report"
			/>,
		);
		expect(html).toContain('href="https://evidence.example/report"');
	});

	it.each([
		"javascript:alert(1)",
		"data:text/html,unsafe",
		"file:///etc/passwd",
		"artifact://receipt/1",
	])("renders %s as inert text", (uri) => {
		const html = renderToStaticMarkup(
			<EvidenceReference uri={uri} label="Evidence" />,
		);
		expect(html).not.toContain("href=");
		expect(html).toContain(uri.replaceAll("&", "&amp;"));
	});
});

describe("Recorded Work outcomes and activity", () => {
	const sha = "a".repeat(40);
	const attempt = {
		id: "77777777-7777-4777-8777-777777777777",
		orgId: item.orgId,
		workItemId: item.id,
		executorType: "external_agent" as const,
		executorId: "export-agent",
		executorSessionId: "codex:customer-export-chat",
		externalSessionKey: "server-bound-session",
		runtimeState: "finished" as const,
		outcome: "succeeded" as const,
		runId: null,
		admissionId: "99999999-9999-4999-8999-999999999999",
		attemptNumber: 2,
		startedAt: "2026-10-03T09:00:00.000Z",
		heartbeatAt: "2026-10-03T09:10:00.000Z",
		expiresAt: null,
		finishedAt: "2026-10-03T09:15:00.000Z",
		summary: "Published the export and checked customer access.",
		metadata: {
			settlement: { mode: "commit", commitSha: sha, commitShas: [sha] },
		},
	};
	it("prefers the server-bound chat key over the executor session UUID", () => {
		const key = "codex:01a0fd32-50e8-7381-b40e-e65f08270651-os-ux";
		const html = renderToStaticMarkup(
			<WorkAttemptActivity
				attempt={{
					executorSessionId: "99999999-9999-4999-8999-999999999999",
					externalSessionKey: key,
				}}
			/>,
		);
		expect(html).toContain("Codex chat · os-ux");
		expect(html).not.toContain("01a0fd32");
		expect(html).not.toContain("99999999");
		expect(workAttemptSessionLabel("codex:customer-export-chat")).toBe(
			"Codex chat",
		);
	});
	it("shows recorded result, finish time and commits without converting them into live verification", () => {
		const html = renderToStaticMarkup(
			<WorkRecordedOutcome attempt={attempt} />,
		);
		expect(html).toContain("Latest run: Finished · Succeeded");
		expect(html).toContain(attempt.summary);
		expect(html).toContain(sha);
		expect(html).toContain('dateTime="2026-10-03T09:15:00.000Z"');
		expect(html).toContain(
			"Check the latest run result and any published changes",
		);
		expect(html).not.toContain("Deployment verified");
	});
	it("preserves unknown settlement and missing historical attribution", () => {
		const html = renderToStaticMarkup(
			<WorkRecordedOutcome
				attempt={{ runtimeState: "finished", outcome: null }}
			/>,
		);
		expect(html).toContain("No recorded outcome");
		expect(html).toContain("Session not recorded");
		expect(html).toContain("Activity time not recorded");
		expect(html).toContain("The latest run has no recorded outcome.");
		expect(html).not.toContain("In progress");
		const missing = renderToStaticMarkup(<WorkRecordedOutcome />);
		expect(missing).toContain("No run result or deployment is recorded here.");
	});
	it("shows last heartbeat as a timestamp without claiming harness liveness", () => {
		const html = renderToStaticMarkup(
			<WorkAttemptActivity
				attempt={{
					externalSessionKey: "claude:bound-session",
					heartbeatAt: attempt.heartbeatAt,
				}}
			/>,
		);
		expect(html).toContain("Agent session");
		expect(html).not.toContain("bound-session");
		expect(html).toContain("Last update");
		expect(html).not.toContain("Online");
	});
	it("accepts only recorded commit hashes and deduplicates legacy plus array metadata", () => {
		expect(
			recordedSettlementCommits({
				settlement: {
					commitSha: sha,
					commitShas: [sha, "b".repeat(40), "https://hostile.test", 42],
				},
			}),
		).toEqual([sha, "b".repeat(40)]);
		expect(recordedSettlementCommits({ settlement: null })).toEqual([]);
		expect(recordedSettlementCommits({ settlement: "not a receipt" })).toEqual(
			[],
		);
	});
	it("keeps the completed outcome ahead of historical progress while paging older Attempts", async () => {
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false, staleTime: Infinity } },
		});
		seedPrincipalNames(queryClient, item.orgId);
		queryClient.setQueryData(workItemDetailQueryOptions(item.id).queryKey, {
			workItem: { ...item, disposition: "completed" },
			project: {
				id: "33333333-3333-4333-8333-333333333333",
				name: "Trusted exports",
				description: null,
			},
			epics: [
				{
					id: "55555555-5555-4555-8555-555555555555",
					orgId: item.orgId,
					projectId: "33333333-3333-4333-8333-333333333333",
					objectiveId: null,
					kind: "operations",
					title: "Verified export rollout",
					description: null,
					stage: "executing",
					accountableOwnerType: "user",
					accountableOwnerId: "owner-1",
					openedAt: "2026-10-01T00:00:00.000Z",
					targetResolutionAt: null,
					proofRef: null,
					closedAt: null,
					createdAt: "2026-10-01T00:00:00.000Z",
					updatedAt: null,
					version: 1,
				},
			],
			evidence: [],
			evidenceNextCursor: null,
			comments: [
				{
					id: "88888888-8888-4888-8888-888888888888",
					workItemId: item.id,
					orgId: item.orgId,
					authorType: "user",
					authorId: "owner-1",
					body: "Activation pending before release",
					createdAt: "2026-10-03T08:00:00.000Z",
					metadata: {},
				},
			],
		});
		queryClient.setQueryData(workItemReadinessQueryOptions(item.id).queryKey, {
			workItemId: item.id,
			state: "not_accepted",
			ready: false,
			reasons: [],
			gates: [],
			derivedAt: attempt.finishedAt,
		});
		const cursor = { at: attempt.startedAt, id: attempt.id };
		queryClient.setQueryData(workItemAttemptsQueryOptions(item.id).queryKey, {
			data: [attempt],
			nextCursor: cursor,
		});
		queryClient.setQueryData(
			workItemAttemptsQueryOptions(item.id, cursor).queryKey,
			{
				data: [
					{
						...attempt,
						id: "66666666-6666-4666-8666-666666666666",
						attemptNumber: 1,
						runtimeState: "failed",
						outcome: "failed",
						summary: "Earlier attempt failed",
						startedAt: "2026-10-02T08:00:00.000Z",
						metadata: {
							routing: {
								executor: "codex",
								model: "gpt-6.1-sol",
								rule: "general",
								reason: "The rules kept the model assigned to this task.",
							},
						},
					},
				],
				nextCursor: null,
			},
		);
		queryClient.setQueryData(workItemEvidenceQueryOptions(item.id).queryKey, {
			data: [],
			nextCursor: null,
		});
		queryClient.setQueryData(workItemEventsQueryOptions(item.id).queryKey, {
			events: [],
			nextSequence: null,
		});
		queryClient.setQueryData(workItemRunStepsQueryOptions(item.id).queryKey, {
			attemptId: attempt.id,
			live: false,
			steps: [{ seq: 0, at: 1, kind: "message", text: "Checked the export" }],
			messages: [],
		});
		const html = renderToStaticMarkup(
			<QueryClientProvider client={queryClient}>
				<WorkItemPage itemId={item.id} />
			</QueryClientProvider>,
		);
		expect(html).toContain("Updates");
		expect(html.indexOf("Checked the export")).toBeGreaterThan(0);
		expect(html.indexOf("Checked the export")).toBeLessThan(
			html.indexOf("Progress and questions from people and tedis."),
		);
		expect(html.indexOf("Recorded outcome")).toBeLessThan(
			html.indexOf("Activation pending before release"),
		);
		expect(html).toContain(attempt.summary);
		expect(html).toContain(
			'href="/work/projects/33333333-3333-4333-8333-333333333333"',
		);
		expect(html).toContain(
			'href="/work/cases/55555555-5555-4555-8555-555555555555"',
		);
		expect(html).toContain("Verified export rollout");
		const host = document.createElement("div");
		document.body.append(host);
		const root = createRoot(host);
		try {
			await act(async () =>
				root.render(
					<QueryClientProvider client={queryClient}>
						<WorkItemPage itemId={item.id} />
					</QueryClientProvider>,
				),
			);
			const disclosure = [...host.querySelectorAll("button")].find(
				(button) => button.textContent?.trim() === "Technical details",
			);
			if (!disclosure) throw new Error("Technical details disclosure missing");
			await act(async () => disclosure.click());
			const next = [...host.querySelectorAll("button")].find(
				(button) =>
					button.getAttribute("aria-label") === "Next page" && !button.disabled,
			);
			if (!next) throw new Error("Attempt next-page control missing");
			await act(async () => next.click());
			const earlierAttempt = host.querySelector(
				'[id="attempt-66666666-6666-4666-8666-666666666666"]',
			);
			expect(earlierAttempt?.textContent).toContain("Run 1");
			expect(earlierAttempt?.textContent).toContain("Runner Codex");
			expect(earlierAttempt?.textContent).toContain("Model gpt-6.1-sol");
			expect(earlierAttempt?.textContent).toContain("Routing rule general");
			expect(earlierAttempt?.textContent).toContain(
				"The rules kept the model assigned to this task.",
			);
			expect(host.textContent).toContain("Latest run: Finished · Succeeded");
			expect(host.textContent).toContain(attempt.summary);
		} finally {
			act(() => root.unmount());
			host.remove();
		}
	});
});

describe("lean activity navigation", () => {
	it("flags overdue recorded activity without calling the harness offline", () => {
		const html = renderToStaticMarkup(
			<WorkAttemptActivity
				attempt={{
					expiresAt: "2020-01-01T00:00:00.000Z",
					heartbeatAt: "2020-01-01T00:00:00.000Z",
				}}
			/>,
		);
		expect(html).toContain("Update overdue");
		expect(html).not.toContain("Offline");
		const ended = renderToStaticMarkup(
			<WorkAttemptActivity
				attempt={{
					expiresAt: "2020-01-01T00:00:00.000Z",
					finishedAt: "2020-01-01T00:00:00.000Z",
				}}
			/>,
		);
		expect(ended).not.toContain("Update overdue");
	});
});

it("renders verified raster evidence as an image", () => {
	const html = renderToStaticMarkup(
		<EvidencePreviewResult
			failed={false}
			preview={{
				status: "available",
				text: "",
				truncated: false,
				imageDataUrl: "data:image/png;base64,aW1hZ2U=",
			}}
		/>,
	);
	expect(html).toContain('alt="Supporting record preview"');
	expect(html).toContain('src="data:image/png;base64,aW1hZ2U="');
});

describe("Attempt telemetry on Work Item pages", () => {
	it("renders model, effort, token breakdown, and estimated cost when present", () => {
		const html = renderToStaticMarkup(
			<WorkRecordedOutcome
				attempt={{
					runtimeState: "finished",
					outcome: "succeeded",
					finishedAt: "2026-12-02T12:28:36.350Z",
					metadata: {
						routing: { model: "claude-sonnet-4-6", effort: "high" },
						usage: {
							input: 1295104,
							cached: 1245235,
							output: 11921,
							reasoning: 2139,
						},
						runnerMetrics: {
							modelId: "claude-opus-5-5",
							effort: "medium",
							costBasis: "metered_rate",
							estimatedCostUsd: 0.0412,
						},
					},
				}}
			/>,
		);
		expect(html).toContain("Model claude-opus-5-5 (medium effort)");
		expect(html).toContain(
			"1,295,104 input, 1,245,235 cached, 11,921 output, 2,139 reasoning tokens",
		);
		expect(html).toContain("Est. $0.04");
	});

	it("falls back to routing model, formats sub-cent cost, and omits unknown cost instead of fake $0.00", () => {
		const unknownCostHtml = renderToStaticMarkup(
			<WorkAttemptActivity
				attempt={{
					finishedAt: "2026-12-02T12:28:36.350Z",
					metadata: {
						routing: { model: "gpt-6.1-sol" },
						runnerMetrics: {
							tokensIn: 14200,
							tokensOut: 650,
							costBasis: "unknown",
							estimatedCostUsd: null,
						},
					},
				}}
			/>,
		);
		expect(unknownCostHtml).toContain("Model gpt-6.1-sol");
		expect(unknownCostHtml).toContain("14,200 input, 650 output tokens");
		expect(unknownCostHtml).not.toContain("$0.00");
		expect(unknownCostHtml).not.toContain("Est.");

		const subCentHtml = renderToStaticMarkup(
			<WorkAttemptActivity
				attempt={{
					finishedAt: "2026-12-02T12:28:36.350Z",
					metadata: {
						runnerMetrics: {
							modelId: "gpt-6.1-mini",
							costBasis: "subscription_share",
							estimatedCostUsd: 0.0034,
						},
					},
				}}
			/>,
		);
		expect(subCentHtml).toContain("Est. $0.0034");
	});
});
