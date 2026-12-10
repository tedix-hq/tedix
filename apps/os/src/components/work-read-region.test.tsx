import { expect, it } from "vite-plus/test";
import { supportReference } from "./work-read-region";

it("accepts only identifier-shaped support references", () => {
	expect(
		supportReference({ data: { traceId: "customer secret" } }),
	).toBeUndefined();
	expect(
		supportReference({
			data: { traceId: "11111111-1111-4111-8111-111111111111" },
		}),
	).toBe("11111111-1111-4111-8111-111111111111");
});
