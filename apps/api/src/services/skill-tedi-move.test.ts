import { expect, it } from "vite-plus/test";
import { targetTediCheck } from "./skill-tedi-move";

it("refuses an inactive, retired or current owner", () => {
	const target = {
		id: "t",
		name: "Operator",
		status: "active" as const,
		retiredAt: null,
	};
	expect(targetTediCheck({ target, ownerTediId: "s" }).status).toBe("pass");
	expect(targetTediCheck({ target, ownerTediId: "t" }).status).toBe("fail");
	expect(
		targetTediCheck({
			target: { ...target, status: "paused" },
			ownerTediId: "s",
		}).status,
	).toBe("fail");
	expect(
		targetTediCheck({
			target: { ...target, retiredAt: "2026-01-01" },
			ownerTediId: "s",
		}).status,
	).toBe("fail");
});
