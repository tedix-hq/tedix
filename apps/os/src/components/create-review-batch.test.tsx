import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vite-plus/test";
import { CreateReviewBatch } from "./create-review-batch";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe("CreateReviewBatch", () => {
	it("names each source selector with its own visible label", async () => {
		const host = document.createElement("div");
		document.body.append(host);
		const root = createRoot(host);
		try {
			await act(async () =>
				root.render(
					<>
						<CreateReviewBatch shareId="share-a" gadgetId="gadget-a" />
						<CreateReviewBatch shareId="share-b" gadgetId="gadget-b" />
					</>,
				),
			);
			const selectors = [...host.querySelectorAll('[role="combobox"]')].filter(
				(selector) => !selector.hasAttribute("aria-label"),
			);
			expect(selectors).toHaveLength(2);
			const ids = selectors.map((selector) => {
				const id = selector.getAttribute("aria-labelledby");
				expect(document.getElementById(id!)?.textContent).toBe(
					"Items come from",
				);
				return id;
			});
			expect(new Set(ids).size).toBe(2);
		} finally {
			await act(async () => root.unmount());
			host.remove();
		}
	});
});
