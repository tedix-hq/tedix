import { expect, it } from "vite-plus/test";
import {
	buildCodeModeDescription,
	MAX_CODEMODE_DESCRIPTION_CHARS,
} from "./codemode-guidance";
import { CONNECT_PAYMENT_DENIED } from "./connect-payment-policy";

it("shortens a long namespace list instead of dropping the payment and modules lines", () => {
	const { description } = buildCodeModeDescription({
		toolCount: 400,
		namespaceCount: 200,
		smallCatalogNamespaces: Array.from(
			{ length: 200 },
			(_, i) => `namespace_${String(i).padStart(3, "0")}`,
		)
			.join(", ")
			.slice(0, 2_000),
		moduleNames: ["zod"],
		compactTypes: "",
		connectionAppSlug: "connect",
		timeoutMs: 30_000,
	});
	expect(description.length).toBeLessThanOrEqual(
		MAX_CODEMODE_DESCRIPTION_CHARS,
	);
	expect(description).toContain(CONNECT_PAYMENT_DENIED);
	expect(description).toContain("Available modules (use import): zod");
	expect(description).toMatch(/Namespaces: namespace_000, .*, …\n/);
});
