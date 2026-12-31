import "@tedix/db/test/register-mocked-d1-client";
import { describe, expect, it, vi } from "vite-plus/test";
vi.mock("cloudflare:workers", () => ({
	WorkerEntrypoint: class {},
	DurableObject: class {},
	WorkflowEntrypoint: class {},
}));
vi.mock("cloudflare:workflows", () => ({
	NonRetryableError: class extends Error {},
}));
vi.mock("@cloudflare/sandbox", () => ({ DirectoryBackupGateway: class {} }));
vi.mock("@tedix/container-runtime/sandbox", () => ({
	NativeContainerSandbox: class {},
}));
vi.mock("../container/site-builder-sandbox", () => ({
	SiteBuilderSandboxRuntime: class {},
}));
vi.mock("../sandbox", () => ({ getSiteBuilderSandbox: vi.fn() }));
const bundles = vi.hoisted(() => vi.fn());
vi.mock("@tedix/provisioning/cms", () => ({
	listTenantBundleVersions: bundles,
}));
import {
	mapImageGenerationStatus,
	mapWorkflowStatus,
	parseCmsServiceKeys,
} from "../cms-deploy-status";
import type { AppBindings } from "../types";

it("reads only string service keys from a JSON object", () => {
	for (const raw of ["null", "[]", '["x"]', "5", '"x"']) {
		expect(parseCmsServiceKeys(raw)).toStrictEqual({});
	}
	expect(parseCmsServiceKeys('{"a":"x","b":1}')).toStrictEqual({ a: "x" });
});

function fixture(active: number, etag = "published", history: unknown[] = []) {
	bundles.mockResolvedValue([{ version: active, etag, isActive: true }]);
	return {
		DB: {},
		BUNDLES_BUCKET: {},
		DEPLOY_WORKFLOW: {
			get: async () => ({
				status: async () => ({
					status: "complete",
					output: { version: 3, etag: "published", url: "https://acme.test" },
				}),
			}),
		},
		SITE_BUILDER_STORAGE: {
			get: async () => ({
				json: async () => ({
					phase: "complete",
					message: "Deploy completed",
					history,
				}),
			}),
		},
	} as any;
}
describe("deployment status reflects activation", () => {
	it("keeps a completed deployment complete when activation cannot be read", async () => {
		const env = fixture(3);
		bundles.mockRejectedValueOnce(new Error("Bundle lookup unavailable"));
		const status = await mapWorkflowStatus(env, "job", "acme");
		expect(status.status).toBe("complete");
		expect(status.message).toBe(
			"Deployment completed; activation could not be verified",
		);
		expect(status.details ?? {}).not.toHaveProperty("activeVersion");
	});
	it("rejects historical false completion after rollback", async () => {
		const status = await mapWorkflowStatus(fixture(2), "job", "acme");
		expect(status.status).toBe("failed");
		expect(status.output).toBeUndefined();
	});
	it("does not hide a health rollback behind later success callbacks", async () => {
		const status = await mapWorkflowStatus(
			fixture(4, "newer", [
				{
					phase: "health-check",
					status: "failed",
					details: { rolledBackTo: 2 },
				},
				{ phase: "health-check", status: "complete" },
			]),
			"job",
			"acme",
		);
		expect(status.status).toBe("failed");
		expect(status.output).toBeUndefined();
	});
	it("preserves historical success when a later deployment supersedes it", async () => {
		const status = await mapWorkflowStatus(fixture(4, "newer"), "job", "acme");
		expect(status.status).toBe("complete");
		expect(status.output?.version).toBe(3);
		expect(status.message).toContain("superseded");
		expect(status.details?.activeVersion).toBe(4);
	});
	it("projects internal Workflow etag out of the public status output", async () => {
		const status = await mapWorkflowStatus(fixture(3), "job", "acme");
		expect(status.output).toEqual({ version: 3, url: "https://acme.test" });
	});
	it("checks the etag of an active deployment", async () => {
		expect(
			(await mapWorkflowStatus(fixture(3, "different"), "job", "acme")).status,
		).toBe("failed");
		expect((await mapWorkflowStatus(fixture(3), "job", "acme")).status).toBe(
			"complete",
		);
	});
});

it("tells the person what to do when a site's first version fails", async () => {
	const env = fixture(1);
	env.DEPLOY_WORKFLOW.get = async () => ({
		status: async () => ({ status: "errored", error: "private build output" }),
	});
	const details = {
		phase: "health-check",
		rollback: "not_available",
		firstVersion: true,
	};
	env.SITE_BUILDER_STORAGE.get = async () => ({
		json: async () => ({
			phase: "failed",
			status: "failed",
			details,
			history: [],
		}),
	});
	const { error } = await mapWorkflowStatus(env, "job", "acme");
	expect(error).toContain("no earlier version to go back to");
	expect(error).toContain("call theme_deploy again");

	details.firstVersion = false;
	expect((await mapWorkflowStatus(env, "job", "acme")).error).toBe(
		"Deploy failed; inspect server logs",
	);
});

it("reports a staged candidate complete without claiming it is active", async () => {
	const env = fixture(2);
	env.DEPLOY_WORKFLOW.get = async () => ({
		status: async () => ({
			status: "complete",
			output: { version: 3, candidateId: "cms-candidate", url: "" },
		}),
	});
	bundles.mockClear();
	const status = await mapWorkflowStatus(env, "job", "acme");
	expect(status.status).toBe("complete");
	expect(status.output).toBeUndefined();
	expect(bundles).not.toHaveBeenCalled();
});

it("keeps image job status private until the snapshot establishes ownership", async () => {
	const jobId = "image-job";
	const snapshot = {
		jobId,
		orgSlug: "acme",
		status: "failed",
		message: "Stored provider error",
		error: "Stored provider error",
		history: [{ status: "failed", message: "Stored provider error" }],
	};
	const getSnapshot = vi.fn().mockResolvedValue({ json: async () => snapshot });
	const getWorkflow = vi.fn().mockResolvedValue({
		status: async () => ({
			status: "errored",
			error: "Owner-only workflow error",
		}),
	});
	const env = {
		IMAGE_GENERATION_WORKFLOW: { get: getWorkflow },
		SITE_BUILDER_STORAGE: { get: getSnapshot },
	} as unknown as AppBindings;
	const notFound = { status: "unknown", jobId };

	expect(
		await mapImageGenerationStatus(env, jobId, (org) => org === "other"),
	).toStrictEqual(notFound);
	getSnapshot.mockResolvedValueOnce(null);
	expect(
		await mapImageGenerationStatus(env, jobId, (org) => org === "acme"),
	).toStrictEqual(notFound);
	expect(getWorkflow).not.toHaveBeenCalled();

	using log = vi.spyOn(console, "error").mockImplementation(() => {});
	expect(
		await mapImageGenerationStatus(env, jobId, (org) => org === "acme"),
	).toStrictEqual({
		...snapshot,
		status: "failed",
		message: "Image generation failed",
		error: "Image generation failed",
		history: [{ status: "failed", message: "Image generation failed" }],
	});
	expect(log).toHaveBeenCalledWith("Image generation workflow failed", {
		jobId,
		exception: expect.objectContaining({
			message: "Owner-only workflow error",
		}),
	});
});
