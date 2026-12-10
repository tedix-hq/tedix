import { expect, it, vi } from "vite-plus/test";
import { logDocsFailure } from "./log";

it("logs exception names and shape without tenant content", () => {
	const log = vi.spyOn(console, "error").mockImplementation(() => {});
	try {
		const root = new Error("private source /tenant/acme/docs/token.md");
		root.name = "AcmeBuildError";
		logDocsFailure(
			"docs.build_failed",
			new AggregateError(
				[root, new TypeError("credential sk_private")],
				"customer text",
				{ cause: new Error("repository https://private.example") },
			),
		);
		expect(log).toHaveBeenCalledExactlyOnceWith({
			component: "docs",
			event: "docs.build_failed",
			exception: {
				name: "AggregateError",
				cause: { name: "Error" },
				errors: [{ name: "Error" }, { name: "TypeError" }],
			},
		});
		expect(JSON.stringify(log.mock.calls)).not.toMatch(
			/private|tenant|credential|token|AcmeBuildError/,
		);
	} finally {
		log.mockRestore();
	}
});
