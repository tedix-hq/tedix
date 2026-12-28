import { expect, it } from "vite-plus/test";
import { approvedWorkIds, withinApproval } from "./approved-work";

const id = "00000000-0000-4000-8000-000000000001";
const saved = (body: string, rest = {}) => ({
	requestId: "request",
	question: "May the test account open these Work pages?",
	body,
	choice: "approve",
	respondedAt: "2026-01-01T00:00:00.000Z",
	byAdmin: true,
	...rest,
});
const yes =
	"Yes. For this Check only, the CTO test account may open Work pages 5b1c1332, c38a3004 and 27726818, read-only. (Answered on Monday.)";

// The test admin can open every Work page of a real organization, so only the
// saved decision keeps a run away from the others.
it("takes the approved pages only from an owner's or admin's newest approval", () => {
	expect(approvedWorkIds([saved(yes)]).ids).toEqual([
		"5b1c1332",
		"c38a3004",
		"27726818",
	]);
	expect(
		approvedWorkIds([
			saved(yes),
			saved(`The test account may open Work page ${id}, read-only`, {
				respondedAt: "2026-01-02T00:00:00.000Z",
			}),
			saved("Done.", { respondedAt: "2026-01-03T00:00:00.000Z" }),
		]).ids,
	).toEqual([id]);

	const later = { respondedAt: "2026-01-02T00:00:00.000Z" };
	for (const answers of [
		[],
		[saved(yes, { byAdmin: false })],
		[saved(yes, { choice: "change" })],
		[saved(yes, { choice: null })],
		[saved(yes), saved("No / Not needed.", { ...later, choice: "reject" })],
		[saved(yes), saved("The test account may open no Work page.", later)],
		[saved("The test account may open Work pages 5b1c1332.")],
		[saved("The test account may open Work pages, read-only.")],
		[saved("The test account may open Work page 5b1c1332, read-only until 9.")],
		[saved("The test account may open Work page 5b1c13325, read-only.")],
		[saved(`Not yet. ${yes}`)],
	])
		expect(() => approvedWorkIds(answers), JSON.stringify(answers)).toThrow(
			"No saved decision",
		);
});

it("lets the browser open the approved pages and only read there", () => {
	const os = "https://acme.os.tedix.dev";
	const page = new URL(`${os}/work/items/${id}`);
	const allowed = (path: string, method = "GET", opensPage = true) =>
		withinApproval({ method, url: new URL(path, os), opensPage }, [page]);
	expect(allowed(page.pathname)).toBe(true);
	expect(allowed("/auth/session-broker/continue?redirect_to=/work")).toBe(true);
	expect(allowed("/api/rpc/workItems/getById", "POST", false)).toBe(true);
	for (const path of [
		"/work",
		`/work/items/${id.replace(/1$/, "2")}`,
		`${page.pathname}/../${id.replace(/1$/, "2")}`,
		"/team",
		"/api/rpc/workItems/getById",
	])
		expect(allowed(path), path).toBe(false);
	expect(allowed(page.pathname, "POST")).toBe(false);
	expect(allowed("/api/rpc/workItems/create", "POST", false)).toBe(false);
});
