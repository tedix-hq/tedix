import { formatBytes } from "@/lib/format";
import type {
	SkillWorkflowArtifactSummary,
	SkillWorkflowStep,
} from "@tedix/api-contract/contracts/cognitive";
import type { RationaleRecord } from "@tedix/api-contract/schemas/rationale-records";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";
import { formatDurationMs } from "@/lib/time";
import { workItemDetailQueryOptions } from "@/lib/os-query-options";
import { RunStatusChip } from "./activity-runs";
import {
	RunArtifactRow,
	RunCostsSection,
	RunErrorAlert,
	RunEvidenceSections,
	RunRationaleRow,
	RunStepRow,
	RunWorkItemLink,
} from "./run-detail-sections";
import { ConnectionRecoveryNotice, extractGateField } from "./run-detail";

it.each(["Restore workspace access", undefined])(
	"links the run's Work item without showing its ID (%s)",
	(title) => {
		const id = "5eed0046-0000-4000-8000-000000000046";
		const client = new QueryClient();
		if (title)
			client.setQueryData<unknown>(workItemDetailQueryOptions(id).queryKey, {
				workItem: { title },
			});
		const html = renderToStaticMarkup(
			<QueryClientProvider client={client}>
				<RunWorkItemLink workItemId={id} />
			</QueryClientProvider>,
		);
		const link = new DOMParser()
			.parseFromString(html, "text/html")
			.querySelector("a");
		expect(link?.getAttribute("href")).toBe(`/work/items/${id}`);
		expect(link?.textContent).toBe(title ?? "Work item");
	},
);

describe("run sections", () => {
	const inspection = {
		run: { id: "run-1", workItemId: null },
		steps: [],
		toolCalls: [],
	};
	const pending = {
		data: undefined,
		isPending: true,
		isError: false,
		error: null,
	};

	it("keeps loading evidence separate from settled empty collections", () => {
		const html = renderToStaticMarkup(
			<RunEvidenceSections
				inspection={inspection}
				artifacts={pending}
				rationale={pending}
			/>,
		);
		expect(html).toContain('aria-label="Loading artifacts"');
		expect(html).toContain('aria-label="Loading rationale"');
		expect(html).toContain("No steps recorded yet");
		expect(html).not.toContain("This run produced no artifacts");
		expect(html).not.toContain("No rationale records reference this run");
		const settled = renderToStaticMarkup(
			<RunEvidenceSections
				inspection={inspection}
				artifacts={pending}
				rationale={{
					data: {
						data: [],
						pagination: { limit: 10, offset: 0, total: 0, hasMore: false },
					},
					isPending: false,
					isError: false,
					error: null,
				}}
			/>,
		);
		expect(settled).toContain("No rationale records reference this run");
		expect(settled).not.toContain("run-1");
	});

	it("retains cached artifact rows when a refresh fails", () => {
		const artifacts: ComponentProps<typeof RunEvidenceSections>["artifacts"] = {
			data: {
				artifacts: [
					{
						path: "outputs/report.txt",
						mimeType: "text/plain",
						sizeBytes: 32,
						outcome: "success",
						attempt: 1,
						storage: "inline",
					},
				],
				truncated: false,
				nextOffset: null,
			},
			isPending: false,
			isError: true,
			error: new Error("Artifact refresh unavailable"),
		};
		const host = document.createElement("div");
		host.innerHTML = renderToStaticMarkup(
			<RunEvidenceSections
				inspection={inspection}
				artifacts={artifacts}
				rationale={pending}
			/>,
		);
		expect(host.textContent).toContain("Artifact refresh unavailable");
		expect(
			host.querySelector('[aria-label="Artifacts"]')?.textContent,
		).toContain("outputs/report.txt");
	});

	it("shows execution counters without inventing a monetary total", () => {
		const html = renderToStaticMarkup(
			<RunCostsSection
				run={{
					id: "run-1",
					costSummary: {
						schemaVersion: 1,
						steps: 3,
						attempts: 4,
						retries: 1,
						toolCalls: 2,
						toolCallsByNamespace: {},
						stepDurationMs: 1500,
						wallMs: 2000,
					},
				}}
				costs={pending}
			/>,
		);
		expect(html).toContain('aria-label="Run cost summary"');
		expect(html).toContain("Duration");
		expect(html).toContain("2s");
		expect(html).not.toContain("$0");
		expect(html).not.toContain("Tokens");
	});
});

describe("RunErrorAlert", () => {
	it("shows the summary and keeps the raw envelope inside collapsed details", () => {
		const error = `Error: McpToolError: ${JSON.stringify({
			partial: true,
			failures: [{ tool: "calendar.create_event", error: "Permission denied" }],
		})}`;
		const host = document.createElement("div");
		host.innerHTML = renderToStaticMarkup(<RunErrorAlert error={error} />);
		expect(
			host.querySelector('[data-slot="alert-description"]')?.textContent,
		).toBe("calendar.create_event failed: Permission denied");
		const trigger = host.querySelector("button");
		expect(trigger?.textContent).toBe("Details");
		expect(trigger?.getAttribute("aria-expanded")).toBe("false");
		const panel = host.querySelector("pre")?.closest("[hidden]");
		expect(panel?.querySelector("pre")?.textContent).toBe(error);
		expect(panel?.hasAttribute("hidden")).toBe(true);
	});

	it("caps the visible reason at one short line and keeps the full text in details", () => {
		const error = `Error: ${"The fictional ledger sync for Northwind Ltd was refused. ".repeat(6)}`;
		const host = document.createElement("div");
		host.innerHTML = renderToStaticMarkup(<RunErrorAlert error={error} />);
		const reason = host.querySelector('[data-slot="alert-description"]');
		expect(reason?.textContent?.length).toBeLessThanOrEqual(120);
		expect(reason?.textContent?.endsWith("…")).toBe(true);
		expect(reason?.className).toContain("truncate");
		expect(host.querySelector("pre")?.textContent).toBe(error);
	});

	it("omits details when the raw error already equals the summary", () => {
		const html = renderToStaticMarkup(
			<RunErrorAlert error="Permission denied" />,
		);
		expect(html).toContain("Permission denied");
		expect(html).not.toContain("Details");
		expect(html).not.toContain("<pre");
	});
});

describe("connection recovery notice", () => {
	it("routes to the correct owner settings and exposes plain-English continuation", () => {
		const gate = {
			schemaVersion: 1 as const,
			status: "waiting" as const,
			eventType: "connection_recovery_" + "a".repeat(24),
			executionEpoch: 2,
			stepName: "book",
			logicalCount: 1,
			namespace: "calendar",
			method: "create_event",
			requestDigest: "b".repeat(64),
			recovery: {
				providerId: "calendar",
				connectionInstanceId: "11111111-1111-4111-8111-111111111111",
				scope: "user" as const,
				scopes: ["calendar"],
			},
		};
		const html = renderToStaticMarkup(
			<ConnectionRecoveryNotice
				gate={gate}
				checking={false}
				onContinue={() => {}}
			/>,
		);
		expect(html).toContain('href="/account/connections"');
		expect(html).toContain("This operation has not run");
		expect(html).toContain("Check connection and continue");
		expect(html).not.toContain(gate.recovery.connectionInstanceId);
		const tenant = renderToStaticMarkup(
			<ConnectionRecoveryNotice
				gate={{ ...gate, recovery: { ...gate.recovery, scope: "tenant" } }}
				checking={true}
				onContinue={() => {}}
			/>,
		);
		expect(tenant).toContain('href="/admin/connections"');
		expect(tenant).toContain("disabled");
	});
});

function makeStep(overrides: Partial<SkillWorkflowStep>): SkillWorkflowStep {
	return {
		path: "epochs/0/steps/fetch/1/attempts/1.json",
		name: "fetch",
		count: 1,
		executionEpoch: 0,
		kind: "attempt",
		outcome: "success",
		provenance: "step_artifact",
		mimeType: "application/json",
		sizeBytes: 128,
		...overrides,
	};
}

describe("RunStatusChip (shared with Activity)", () => {
	it("renders the status as a data-status Kumo badge, sentence-cased", () => {
		const html = renderToStaticMarkup(<RunStatusChip status="failed" />);
		expect(html).toContain('data-status="failed"');
		expect(html).toContain("Failed");
		expect(html).toContain('data-slot="badge"');
	});
});

describe("RunStepRow", () => {
	it("renders name, kind, status, and duration", () => {
		const html = renderToStaticMarkup(
			<RunStepRow step={makeStep({ status: "succeeded", durationMs: 1500 })} />,
		);
		expect(html).toContain(">fetch</strong>");
		expect(html).toContain("attempt");
		expect(html).toContain("succeeded");
		expect(html).toContain("1.5s");
		expect(html).toContain('data-outcome="success"');
	});

	it("labels tool calls with namespace.method and later attempts", () => {
		const html = renderToStaticMarkup(
			<RunStepRow
				step={makeStep({
					kind: "tool_call",
					namespace: "gmail",
					method: "send",
					attempt: 2,
					outcome: "failure",
					status: "failed",
				})}
			/>,
		);
		expect(html).toContain("gmail.send");
		expect(html).toContain("attempt 2");
		expect(html).toContain('data-outcome="failure"');
	});

	it("falls back to the outcome when no lifecycle status exists", () => {
		const html = renderToStaticMarkup(
			<RunStepRow step={makeStep({ outcome: "pending", status: null })} />,
		);
		expect(html).toContain("pending");
	});
});

describe("RunArtifactRow", () => {
	const artifact: SkillWorkflowArtifactSummary = {
		path: "outputs/report.json",
		mimeType: "application/json",
		sizeBytes: 2048,
		outcome: "success",
		attempt: 1,
		storage: "r2",
		sha256: "abcdef0123456789",
	};

	it("renders the ref, size, storage, and integrity hash", () => {
		const html = renderToStaticMarkup(<RunArtifactRow artifact={artifact} />);
		expect(html).toContain("outputs/report.json");
		expect(html).toContain("2 KB");
		expect(html).toContain("stored file");
		expect(html).toContain("sha256 abcdef012345");
		expect(html).toContain('data-slot="icon-frame"');
		expect(html).toContain('data-appearance="fill"');
		expect(html).toContain('data-size="md"');
	});
});

describe("RunRationaleRow", () => {
	const record: RationaleRecord = {
		id: "rat-1",
		tediId: "tedi-1",
		orgId: "org-1",
		action: "Escalated the invoice",
		rationale: "Amount exceeded the autonomous budget.",
		category: "escalation",
		confidence: 0.85,
		evidence: {},
		outcome: null,
		outcomeStatus: "pending",
		approvalRequestId: null,
		objectiveId: null,
		runId: "run-1",
		workItemId: "wi-1",
		toolCallRefs: null,
		proofRef: null,
		createdAt: "2026-08-13T00:00:00.000Z",
		completedAt: null,
	};

	it("renders action, rationale, confidence, and links", () => {
		const html = renderToStaticMarkup(
			<QueryClientProvider client={new QueryClient()}>
				<RunRationaleRow record={record} />
			</QueryClientProvider>,
		);
		expect(html).toContain("Escalated the invoice");
		expect(html).toContain("Amount exceeded the autonomous budget.");
		expect(html).toContain("confidence 85%");
		const link = new DOMParser()
			.parseFromString(html, "text/html")
			.querySelector("a");
		expect(link?.getAttribute("href")).toBe("/work/items/wi-1");
		expect(link?.textContent).toBe("Work item");
		expect(html).toContain('data-slot="icon-frame"');
		expect(html).toContain('data-appearance="fill"');
	});
});

describe("formatting helpers", () => {
	it("formats durations with the shared dialect", () => {
		expect(formatDurationMs(250)).toBe("250ms");
		expect(formatDurationMs(1500)).toBe("1.5s");
		expect(formatDurationMs(65_000)).toBe("1m 05s");
		expect(formatDurationMs(120_000)).toBe("2m");
		expect(formatDurationMs(null)).toBeNull();
	});

	it("formats byte sizes", () => {
		expect(formatBytes(512)).toBe("512 B");
		expect(formatBytes(2048)).toBe("2 KB");
		expect(formatBytes(3 * 1024 * 1024)).toBe("3 MB");
	});
});

describe("approval evidence extraction", () => {
	it("reads approvalId and eventType from wait_for_event step data", () => {
		const step = makeStep({
			kind: "wait_for_event",
			status: "waiting",
			data: { approvalId: "apr-1", eventType: "approval" },
		});
		expect(extractGateField(step, "approvalId")).toBe("apr-1");
		expect(extractGateField(step, "eventType")).toBe("approval");
	});

	it("returns null when the evidence carries no approval id", () => {
		expect(
			extractGateField(makeStep({ data: "raw text" }), "approvalId"),
		).toBeNull();
		expect(extractGateField(makeStep({ data: null }), "approvalId")).toBeNull();
		expect(extractGateField(makeStep({ data: {} }), "eventType")).toBeNull();
	});
});
