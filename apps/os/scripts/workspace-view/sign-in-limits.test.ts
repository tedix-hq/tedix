import { expect, it } from "vite-plus/test";
import {
	approvalRefusal,
	namedTestWorkspaces,
	parsePermissionLink,
	parseTestLink,
	testOsUrl,
	withoutAddress,
} from "./sign-in-limits";

const id = "00000000-0000-4000-8000-000000000001";
const other = "00000000-0000-4000-8000-000000000002";
const acme = "https://acme.os.tedix.dev";
const cliClient =
	"https://os.tedix.dev/.well-known/oauth-client/tedix-cli.json";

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

// The test admin can approve access to real organizations too.
it("approves access only as the test account and only to the test organization", () => {
	const test = { subject: "tester", organizations: ["org_test"] };
	const request = { subject: "tester", organizations: ["org_test"] };
	expect(approvalRefusal(request, test)).toBeUndefined();
	for (const refused of [
		{ ...request, subject: "someone-else" },
		{ ...request, subject: undefined },
		{ ...request, organizations: ["org_acme"] },
		{ ...request, organizations: ["org_test", "org_acme"] },
		{ ...request, organizations: [] },
		{ ...request, clientId: cliClient },
	])
		expect(approvalRefusal(refused, test), JSON.stringify(refused)).toBeTypeOf(
			"string",
		);
	// Unknown on both sides must not count as a match.
	expect(
		approvalRefusal(
			{ organizations: [undefined] },
			{ organizations: [undefined] },
		),
	).toBeTypeOf("string");
});

it("opens only an application's request for access to Tedix", () => {
	const request = (
		origin: string,
		client = "https://app.example/client.json",
	) =>
		`${origin}/oauth2/v1/apps/authorize?client_id=${encodeURIComponent(client)}&redirect_uri=http%3A%2F%2F127.0.0.1%3A1%2Fcallback`;
	const own = request("https://auth.tedix.dev");
	expect(parsePermissionLink(own).href).toBe(own);
	for (const link of [
		request("https://accounts.google.com"),
		request("https://github.com"),
		request("https://auth.tedix.dev", cliClient),
		"https://auth.tedix.dev/oauth2/v1/apps/authorize",
		undefined,
	])
		expect(() => parsePermissionLink(link), link).toThrow(/approv/i);
});

it("takes the account's address out of a result", () => {
	const result = { shown: ["Signed in as Check+A@example.test."], count: 1 };
	expect(withoutAddress(result, "check+a@example.test")).toEqual({
		shown: ["Signed in as <test account>."],
		count: 1,
	});
});
