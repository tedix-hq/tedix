import { agentSessionEvents } from "@tedix/db/schema-pg/tables/external-agents";
import { projects } from "@tedix/db/schema-pg/tables/work";
import { decodeAiGatewayAttribution } from "@tedix/api-contract/schemas/ai-gateway-attribution";
import { listAgentSessionRequests } from "@tedix/db/queries/agent-session-requests";
import {
	getAgentSessionActivitySnapshot,
	listAgentSessionActivityCoverage,
	listRecentAgentSessionTurns,
} from "@tedix/db/queries/agent-session-turn-reads";
import { migratedCoreFixture } from "../../test/core-postgres";
import { expect, it, vi } from "vite-plus/test";
import { agentSessionEventBodies } from "./agent-session-event-bodies";
import type { LedgerModel } from "./agent-session-ledger-model";
import { observeAgentSessionRequests } from "./agent-session-ledger-recording";
import {
	acceptAgentSessionEvents,
	workersAiLedgerModel,
	processAgentSessionEvents,
} from "./agent-session-request-ledger";

const billing = vi.hoisted(() => {
	let next = 0;
	return {
		reserve: vi.fn(
			async (_env: unknown, input: { context: Record<string, unknown> }) => ({
				...input.context,
				executionId: `execution-${++next}`,
			}),
		),
	};
});
vi.mock("../rpc/routers/kernel/billing-reservation", () => ({
	reserveKernelBilling: billing.reserve,
}));
vi.mock("../rpc/routers/kernel/billing-execution", () => ({
	kernelRegionalExecution: () => undefined,
	kernelProviderRate: () => undefined,
	applyKernelProviderCredential: () => false,
}));

const SCOPE = {
	organizationId: "org-example",
	userId: "user-ada",
	harness: "claude-code" as const,
	sessionKey: "11111111-2222-4333-8444-555555555555",
};
const T0 = "2026-10-06T10:00:00.000Z";

async function fixture() {
	const { db, engine } = await migratedCoreFixture();
	await engine.exec(`
		INSERT INTO organizations (id, name, slug)
		VALUES ('org-example', 'Example', 'example'), ('org-other', 'Other', 'other');
	`);
	return db;
}

it("deduplicates requests and files them using only the owner's project briefs", async () => {
	const db = await fixture();
	const project = {
		id: "project-example",
		orgId: SCOPE.organizationId,
		key: "DOCS",
		name: "Documentation",
		description: "Installation and onboarding guides",
		createdAt: T0,
	};
	await db.insert(projects).values([
		project,
		{
			...project,
			id: "project-private",
			orgId: "org-other",
			description: "Private project brief",
		},
	]);
	const message = "Improve the installation guide";
	const model: LedgerModel = async () =>
		JSON.stringify({
			requests: [
				{ kind: "request", text: message },
				{ kind: "request", text: message.toUpperCase() },
			],
		});
	const chooseProject = vi.fn<NonNullable<LedgerModel["chooseProject"]>>(
		async () => ({ projectId: project.id, confidence: 0.9, actionable: true }),
	);
	model.routeProjects = true;
	model.chooseProject = chooseProject;
	await observeAgentSessionRequests(db, model, {
		...SCOPE,
		message,
		sourceAt: T0,
		repository: null,
		now: T0,
	});
	expect(chooseProject).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({
			projectIds: [project.id],
			context: expect.stringContaining(project.description),
		}),
	);
	expect(chooseProject.mock.calls[0]![0].context).not.toContain(
		"Private project brief",
	);
	expect(await listAgentSessionRequests(db, SCOPE)).toMatchObject([
		{ text: message, projectId: project.id },
	]);
});

it("routes ledger inference through the billed Gateway while keeping the observer on Workers AI", async () => {
	const run = vi.fn().mockResolvedValue({ response: '{"requests":[]}' });
	const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
		Response.json({
			status: "completed",
			output: [
				{
					type: "message",
					content: [{ type: "output_text", text: '{"updates":[]}' }],
				},
			],
		}),
	);
	const model = workersAiLedgerModel(
		{
			AI: { run, fetch } as unknown as Ai,
			AI_GATEWAY_ACCOUNT_ID: "example-account",
			AI_GATEWAY_LLM_ID: "example-gateway",
			AI_GATEWAY_BINDING_PROVIDERS: "azure-openai",
			AZURE_OPENAI_RESOURCE: "example-resource",
		},
		SCOPE.organizationId,
	);
	await model("system", "prompt", "agent-session-request-observer");
	expect(
		await model("system", "full turn", "agent-session-request-reflector"),
	).toBe('{"updates":[]}');
	await model.extractObligations([], "Lead words", "User request");
	const longSources = [
		{
			id: "long-turn",
			body: "Completed work. ".repeat(14_000),
			activity: "Failed upload",
		},
	];
	await model.reflectLessons(longSources);
	await model("system", "portfolio", "agent-session-project-routing");
	expect(run).toHaveBeenCalledTimes(1);
	expect(run.mock.calls[0]?.[0]).toBe(
		"@cf/meta/llama-3.3-70b-instruct-fp8-fast",
	);
	const [url, reflection] = fetch.mock.calls[0]!;
	expect(url).toContain("/azure-openai/example-resource/openai/v1/responses");
	expect(JSON.parse(reflection.body as string)).toMatchObject({
		model: "gpt-6.1-sol",
		input: "full turn",
	});
	expect(JSON.parse(fetch.mock.calls[2]![1].body as string).input).toBe(
		JSON.stringify(longSources),
	);
	const gatewayCalls = fetch.mock.calls.map(([, request]) => {
		const headers = new Headers(request.headers);
		const metadata = JSON.parse(headers.get("cf-aig-metadata")!);
		return {
			orgId: metadata.orgId,
			source: metadata.source,
			executionId: decodeAiGatewayAttribution(metadata.attribution)
				?.executionId,
			apiKey: headers.get("api-key"),
		};
	});
	expect(gatewayCalls).toEqual(
		[
			"agent-session-request-reflector",
			"agent-session-request-intake",
			"agent-session-lesson-reflector",
			"agent-session-project-routing",
		].map((source, index) => ({
			orgId: SCOPE.organizationId,
			source,
			executionId: `execution-${index + 1}`,
			apiKey: null,
		})),
	);
	expect(billing.reserve).toHaveBeenCalledWith(
		expect.anything(),
		expect.objectContaining({ source: "system" }),
	);

	const cancel = vi.fn();
	fetch.mockResolvedValueOnce(
		new Response(new ReadableStream({ cancel }), { status: 500 }),
	);
	expect(
		await model("system", "prompt", "agent-session-request-reflector"),
	).toBeNull();
	expect(cancel).toHaveBeenCalledOnce();
	fetch.mockResolvedValueOnce(
		new Response("private upstream detail", { status: 429 }),
	);
	await expect(
		model("system", "portfolio", "agent-session-project-routing"),
	).rejects.toThrow("Request filing model HTTP 429");
	fetch.mockRejectedValueOnce(
		new DOMException("private upstream detail", "TimeoutError"),
	);
	await expect(
		model("system", "portfolio", "agent-session-project-routing"),
	).rejects.toThrow("Request filing model exceeded its 24-second deadline");
});

it("replays uploads without duplicating events and processes bodies from private R2 storage", async () => {
	const db = await fixture();
	const objects = new Map<string, ArrayBuffer>();
	const bucket = {
		put: vi.fn(async (key: string, value: ArrayBuffer) => {
			objects.set(key, value);
		}),
		get: vi.fn(async (key: string) => {
			const bytes = objects.get(key);
			return bytes ? { arrayBuffer: async () => bytes } : null;
		}),
	};
	const eventBodies = agentSessionEventBodies(bucket);
	const owner = { ...SCOPE, eventBodies };
	const prompt = {
		...SCOPE,
		kind: "prompt",
		sourceAt: T0,
		text: "Add a dark mode toggle",
	} as const;
	const turn = {
		...SCOPE,
		kind: "turn",
		sourceAt: "2026-10-06T10:01:00.000Z",
		text: "The toggle is ready",
		activity: "Edited settings",
	} as const;
	const upload = {
		...owner,
		now: T0,
		events: [prompt, turn],
	};
	bucket.put.mockRejectedValueOnce(new Error("R2 unavailable"));
	await expect(acceptAgentSessionEvents(db, upload)).rejects.toThrow(
		"R2 unavailable",
	);
	expect(await acceptAgentSessionEvents(db, upload)).toEqual({
		accepted: 2,
		duplicates: 0,
	});
	expect(await acceptAgentSessionEvents(db, upload)).toEqual({
		accepted: 0,
		duplicates: 2,
	});
	const stored = await db.select().from(agentSessionEvents);
	expect(stored.map(({ body, activity }) => ({ body, activity }))).toEqual([
		{ body: "", activity: null },
		{ body: "", activity: null },
	]);
	const infer = vi
		.fn<LedgerModel>()
		.mockImplementation(async (_system, _prompt, surface) =>
			surface === "agent-session-request-observer"
				? JSON.stringify({ requests: [{ kind: "request", text: prompt.text }] })
				: '{"updates":[]}',
		);
	const model = Object.assign(infer, {
		extractObligations: async () => '{"new":[]}',
		reflectLessons: async () => '{"lessons":[]}',
	});
	expect(
		await processAgentSessionEvents(db, model, owner, { now: () => T0 }),
	).toBe(2);
	expect(infer).toHaveBeenCalledWith(
		expect.any(String),
		expect.stringContaining(prompt.text),
		"agent-session-request-observer",
	);
	const reflected = infer.mock.calls.find(
		([, , surface]) => surface === "agent-session-request-reflector",
	)?.[1];
	expect(reflected).toContain(turn.text);
	expect(reflected).toContain(turn.activity);
	expect(
		await listAgentSessionActivityCoverage(db, {
			...owner,
			since: "2026-10-01",
			until: "2026-10-07",
			snapshotId: await getAgentSessionActivitySnapshot(db, owner),
		}),
	).toMatchObject([{ eventCount: 2, activityDigestCount: 1 }]);
	const key = stored.find((row) => row.kind === "turn")!.bodyR2Key!;
	await expect(
		eventBodies.read({ ...owner, organizationId: "org-other" }, key),
	).rejects.toThrow("Invalid session event body key");
	await expect(
		eventBodies.read({ ...owner, userId: "other-user" }, key),
	).rejects.toThrow("Invalid session event body key");
	objects.delete(key);
	await expect(
		listRecentAgentSessionTurns(db, { ...owner, before: "2026-10-07" }),
	).rejects.toThrow("Session event body missing");
});
