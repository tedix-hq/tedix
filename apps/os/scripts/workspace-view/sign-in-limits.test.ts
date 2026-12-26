import { expect, it } from "vite-plus/test";
import {
	namedTestWorkspaces,
	parseTestLink,
	testOsUrl,
	withoutAddress,
} from "./sign-in-limits";

const id = "00000000-0000-4000-8000-000000000001";
const other = "00000000-0000-4000-8000-000000000002";
const acme = "https://acme.os.tedix.dev";

// The test admin is an admin of real organizations too, so a run must not
// reach them through a link its Work merely mentions.
it("opens another organization only at a test workspace the Work names", () => {
	const named = namedTestWorkspaces(
		`Report: ${acme}/workspace/${other}. Test workspace: [Check](${acme}/workspace/${id}).`,
	);
	expect([...named]).toEqual([[id, `${acme}/`]]);
	expect(parseTestLink(`${acme}/workspace/${id}?pane=chat`, named).origin).toBe(
		acme,
	);
	for (const link of [
		`${acme}/workspace/${other}`,
		`${acme}/work`,
		`${acme}/workspace/${id}/../../team`,
		`https://other.os.tedix.dev/workspace/${id}`,
		undefined,
	])
		expect(() => parseTestLink(link, named), link).toThrow("can be opened");
	expect(parseTestLink(`${testOsUrl}team`, new Map()).pathname).toBe("/team");
});

it("names no workspace on a host that is not a Tedix OS organization", () => {
	for (const link of [
		`https://acme.os.tedix.dev.example.com/workspace/${id}`,
		`https://os.tedix.dev/workspace/${id}`,
		`${acme}/outputs/${id}`,
	])
		expect(namedTestWorkspaces(`Test workspace: ${link}`).size, link).toBe(0);
});

it("takes the account's address out of a result", () => {
	const result = { shown: ["Signed in as Check+A@example.test."], count: 1 };
	expect(withoutAddress(result, "check+a@example.test")).toEqual({
		shown: ["Signed in as <test account>."],
		count: 1,
	});
});
