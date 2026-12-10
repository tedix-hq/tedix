import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const api = vi.hoisted(() => ({ list: vi.fn(), review: vi.fn() }));
vi.mock("@/lib/api", () => ({
	osApi: {
		memoryEntities: {
			listResolutionProposals: api.list,
			reviewResolution: api.review,
		},
	},
}));
vi.mock("@/components/kumo/toast", () => ({
	toast: { success: vi.fn(), error: vi.fn() },
}));

import { MemoryEntityProposals } from "./memory-entity-proposals";

const ID = "00000000-0000-4000-8000-000000000001";
const proposal = {
	decision: {
		id: ID,
		version: 3,
		operation: "link_mention",
		confidence: 0.9,
		proposedByType: "tedi",
		proposedById: "tedi-1",
		rationale: "Same domain name.",
	},
	mention: { surfaceForm: "Acme GmbH" },
	candidateEntity: { displayName: "Acme" },
	currentEntity: null,
};

afterEach(() => {
	document.body.innerHTML = "";
	vi.clearAllMocks();
});

describe("MemoryEntityProposals", () => {
	it("lists a pending proposal and sends the review with its version", async () => {
		api.list.mockResolvedValue({ proposals: [proposal], nextCursor: null });
		api.review.mockResolvedValue({});
		const host = document.createElement("div");
		document.body.append(host);
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		await act(async () => {
			createRoot(host).render(
				<QueryClientProvider client={client}>
					<MemoryEntityProposals />
				</QueryClientProvider>,
			);
		});
		await vi.waitFor(() => expect(host.textContent).toContain("Acme GmbH"));
		expect(host.textContent).toContain("Acme");
		const buttons = [...host.querySelectorAll("button")];
		const reject = buttons.find((b) => b.textContent === "Reject")!;
		expect(reject.disabled).toBe(true);
		const input = host.querySelector("input")!;
		await act(async () => {
			const set = Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			)!.set!;
			set.call(input, "Not the same company");
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await act(async () => reject.click());
		await vi.waitFor(() => expect(api.review).toHaveBeenCalled());
		expect(api.review.mock.calls[0]![0]).toEqual({
			decisionId: ID,
			expectedDecisionVersion: 3,
			outcome: "reject",
			reviewRationale: "Not the same company",
		});
	});
});
