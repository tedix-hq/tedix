import { expect, it } from "vite-plus/test";
import { onlyReads, parseOsLink } from "./open-link";

const os = "https://acme.os.tedix.dev";
const preview = "org/tedi/lease/00000000-0000-4000-8000-000000000001";

// The browser holds an admin session, so a link must not take it elsewhere.
it("opens only pages and Computer previews on the organization's OS host", () => {
	for (const link of [
		undefined,
		"/work",
		"https://os.tedix.dev/work",
		"https://other.os.tedix.dev/work",
		"https://acme.os.tedix.dev.example.com/work",
		"https://acme.os.tedix.dev@example.com/work",
		"http://acme.os.tedix.dev/work",
		`${os}/auth/session-broker/status`,
		`${os}/api/computer-preview/open/../../rpc/workItems/create`,
	])
		expect(() => parseOsLink(link, os), link).toThrow("can be opened");
	expect(parseOsLink(`${os}/outputs/1?view=read`, os).pathname).toBe(
		"/outputs/1",
	);
	expect(
		parseOsLink(`${os}/api/computer-preview/open/${preview}`, os).origin,
	).toBe(os);
});

it("lets the opened page read but not change anything", () => {
	const page = new URL(`${os}/outputs/1`);
	const allowed = (path: string, method = "POST", link = page) =>
		onlyReads(method, new URL(path, os), link);
	expect(allowed("/api/rpc/osWorkspaces/outputs/library")).toBe(true);
	expect(allowed("/api/rpc/workItems/getById")).toBe(true);
	// Opening an Output in its workspace asks for this write by itself.
	expect(allowed("/api/rpc/osWorkspaces/gadgets/installOutputEditor")).toBe(
		false,
	);
	expect(allowed("/api/rpc/workItems/create")).toBe(false);
	expect(allowed("/api/rpc/not/known")).toBe(false);
	const grant = `https://content.example.com/computer-preview/view/${preview}`;
	expect(allowed(grant)).toBe(false);
	const open = new URL(`${os}/api/computer-preview/open/${preview}`);
	expect(allowed(grant, "POST", open)).toBe(true);
	expect(allowed(`${grant}/save`, "POST", open)).toBe(false);
});
