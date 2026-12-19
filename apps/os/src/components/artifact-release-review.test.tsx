import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const api = vi.hoisted(() => ({
	get: vi.fn(),
	create: vi.fn(),
	approve: vi.fn(),
	revoke: vi.fn(),
	share: vi.fn(),
	writeText: vi.fn(),
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		cognitiveRuntime: {
			createRedactedArtifactRevision: api.create,
			createArtifactShareLink: api.share,
		},
	},
	getAuthenticatedOsApi: () => ({
		cognitiveRuntime: {
			approveArtifactRelease: api.approve,
			revokeArtifactRelease: api.revoke,
		},
	}),
}));
vi.mock("@/lib/query-options/home", () => ({
	artifactReleaseTargetQueryOptions: (tediId: string, artifactId: string) => ({
		queryKey: ["release", tediId, artifactId],
		queryFn: () => api.get(artifactId),
	}),
}));
vi.mock("@/lib/step-up-auth", () => ({
	useStepUpAuth: () => ({
		requireStepUp: (callback: (token: string) => void) =>
			callback("step-up-token"),
		StepUpDialog: () => null,
	}),
}));
vi.mock("@/lib/use-os-preferences", () => ({
	useOsOperationalContext: () => ({
		data: { organization: { descopeTenantId: "tenant-1" } },
	}),
}));
vi.mock("@/components/kumo/toast", () => ({
	toast: { success: vi.fn(), error: vi.fn() },
}));
vi.mock("@/components/kumo/checkbox", () => ({
	Checkbox: ({
		checked,
		onCheckedChange,
	}: {
		checked: boolean;
		onCheckedChange: (checked: boolean) => void;
	}) => (
		<input
			type="checkbox"
			checked={checked}
			onChange={(event) => onCheckedChange(event.target.checked)}
		/>
	),
}));

import { ArtifactReleaseReview } from "./artifact-release-review";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
const cleanups: Array<() => void> = [];
afterEach(async () => {
	await act(async () => {
		cleanups.splice(0).forEach((cleanup) => cleanup());
	});
	vi.resetAllMocks();
});

async function waitForReview(assertion: () => void) {
	await vi.waitFor(async () => {
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 10));
		});
		assertion();
	});
}

async function renderReview() {
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	cleanups.push(() => {
		root.unmount();
		client.clear();
		container.remove();
	});
	await act(async () => {
		root.render(
			<QueryClientProvider client={client}>
				<ArtifactReleaseReview tediId="tedi-1" artifactId="source-1" />
			</QueryClientProvider>,
		);
	});
	await clickButton(container, "Review private artifact");
	return container;
}

function button(container: HTMLElement, label: string) {
	const match = [...container.querySelectorAll("button")].find(
		(button) =>
			(button.getAttribute("aria-label") ?? button.textContent) === label,
	);
	if (!match) throw new Error(`Missing button: ${label}`);
	return match;
}

async function clickButton(container: HTMLElement, label: string) {
	await act(async () => {
		button(container, label).click();
	});
}

async function fillTextarea(
	container: HTMLElement,
	label: string,
	value: string,
) {
	const field = container.querySelector(`textarea[aria-label="${label}"]`);
	if (!(field instanceof HTMLTextAreaElement)) {
		throw new Error(`Missing textarea: ${label}`);
	}
	await act(async () => {
		// Use the native setter so React detects a change when input fires.
		Object.getOwnPropertyDescriptor(
			HTMLTextAreaElement.prototype,
			"value",
		)?.set?.call(field, value);
		field.dispatchEvent(new Event("input", { bubbles: true }));
	});
}

describe("ArtifactReleaseReview", () => {
	it("closes while loading the preview and after the preview fails", async () => {
		const preview = Promise.withResolvers<never>();
		api.get.mockReturnValue(preview.promise);
		const container = await renderReview();

		expect(
			container.querySelector('[aria-label="Loading preview"]'),
		).not.toBeNull();
		await clickButton(container, "Close");
		expect(container.textContent).toBe("Review private artifact");

		await clickButton(container, "Review private artifact");
		await act(async () => {
			preview.reject(new Error("Could not load preview"));
		});
		await waitForReview(() =>
			expect(container.textContent).toContain("Preview unavailable"),
		);
		await clickButton(container, "Close");
		expect(container.textContent).toBe("Review private artifact");
	});

	it("moves from exact source preview through approval, link mint, and revocation", async () => {
		const digestA = "a".repeat(64);
		const digestB = "b".repeat(64);
		const source = {
			review: null,
			sourcePreview: {
				parentArtifactId: "source-1",
				parentContentDigest: digestA,
				sourceStatus: "unknown_history",
				sourceNotice: "Observed prefix is incomplete",
				parentPreview: {
					artifactId: "source-1",
					digest: digestA,
					text: "private source",
					mimeType: "text/plain; charset=utf-8",
				},
			},
		};
		const review = {
			candidateId: "candidate-1",
			parentArtifactId: "source-1",
			parentContentDigest: digestA,
			childArtifactId: "child-1",
			childContentDigest: digestB,
			sourceStatus: "unknown_history",
			sourceNotice: "Observed prefix is incomplete",
			reviewHeadId: "candidate-1",
			activeApprovalId: null,
			recordedApprovalId: null,
			releaseActive: false,
			reviewability: "reviewable",
			createdAt: "2026-09-23T00:00:00Z",
			parentPreview: source.sourcePreview.parentPreview,
			candidatePreview: {
				artifactId: "child-1",
				digest: digestB,
				text: "safe redaction",
				mimeType: "text/plain; charset=utf-8",
			},
		};
		let approved = false;
		api.get.mockImplementation((id: string) =>
			id === "source-1"
				? source
				: {
						review: approved
							? {
									...review,
									reviewHeadId: "approval-1",
									activeApprovalId: "approval-1",
									recordedApprovalId: "approval-1",
									releaseActive: true,
								}
							: review,
						sourcePreview: null,
					},
		);
		api.create
			.mockRejectedValueOnce(new Error("outcome unknown"))
			.mockResolvedValue({ review });
		api.approve.mockImplementation(() => {
			approved = true;
		});
		const share = Promise.withResolvers<{ url: string }>();
		api.share.mockReturnValue(share.promise);
		const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
		Object.defineProperty(navigator, "clipboard", {
			configurable: true,
			value: { writeText: api.writeText },
		});
		cleanups.push(() => {
			if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
			else Reflect.deleteProperty(navigator, "clipboard");
		});
		const container = await renderReview();
		await waitForReview(() =>
			expect(container.textContent).toContain("private source"),
		);
		await clickButton(container, "Close");
		expect(container.textContent).toBe("Review private artifact");
		await clickButton(container, "Review private artifact");
		await fillTextarea(container, "Redacted candidate text", "safe redaction");
		await clickButton(container, "Create private candidate");
		await waitForReview(() =>
			expect(button(container, "Create private candidate").disabled).toBe(
				false,
			),
		);
		await clickButton(container, "Create private candidate");
		await waitForReview(() =>
			expect(container.textContent).toContain("Redacted copy"),
		);
		const idempotencyKey = api.create.mock.calls[0]?.[0].idempotencyKey;
		expect(idempotencyKey).toEqual(expect.any(String));
		expect(api.create).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({
				expectedParentDigest: digestA,
				content: "safe redaction",
				idempotencyKey,
			}),
		);
		const reasonLabel = "Owner attestation or revocation reason";
		await fillTextarea(container, reasonLabel, "I reviewed every byte");
		const checkbox = container.querySelector<HTMLInputElement>(
			'input[type="checkbox"]',
		);
		if (!checkbox) throw new Error("Missing source history acknowledgment");
		await act(async () => {
			checkbox.click();
		});
		await clickButton(container, "Approve exact revision");
		expect(api.approve).toHaveBeenCalledWith(
			expect.objectContaining({
				childContentDigest: digestB,
				acknowledgeIncompleteSourceHistory: true,
			}),
		);
		await waitForReview(() =>
			expect(button(container, "Get approved link").disabled).toBe(false),
		);
		const shareButton = button(container, "Get approved link");
		await act(async () => {
			shareButton.click();
			shareButton.click();
		});
		expect(api.share.mock.calls).toEqual([
			[{ tediId: "tedi-1", artifactId: "child-1" }],
		]);
		expect(shareButton.disabled).toBe(true);
		expect(shareButton.getAttribute("aria-busy")).toBe("true");
		await act(async () => {
			share.resolve({ url: "https://artifact.test/release" });
		});
		await clickButton(container, "Copy approved link");
		expect(api.writeText).toHaveBeenCalledWith("https://artifact.test/release");
		await fillTextarea(container, reasonLabel, "Withdraw this release");
		await clickButton(container, "Revoke");
		expect(api.revoke).toHaveBeenCalledWith(
			expect.objectContaining({
				expectedApprovalId: "approval-1",
				childContentDigest: digestB,
			}),
		);
	});
});
