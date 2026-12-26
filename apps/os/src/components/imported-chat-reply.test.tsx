import { renderToStaticMarkup } from "react-dom/server";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import { ImportedChatReply } from "./imported-chat-reply";

const ORIGIN = "https://acme.tedix.test";
const WORKSPACE = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const CHAT = "33333333-3333-4333-8333-333333333333";

const render = (text: string) =>
	renderToStaticMarkup(<ImportedChatReply text={text} />);

beforeEach(() => vi.stubGlobal("window", { location: { origin: ORIGIN } }));
afterEach(() => vi.unstubAllGlobals());

describe("ImportedChatReply", () => {
	it("opens each listed chat in its workspace", () => {
		const expected = `href="/chat?workspace=${WORKSPACE}&amp;conversation=ws%3A${WORKSPACE}%3A${CHAT}"`;
		for (const destination of [
			`/chat?workspace=${WORKSPACE}&conversation=${CHAT}`,
			`${ORIGIN}/chat?workspace=${WORKSPACE}&conversation=ws%3A${WORKSPACE}%3A${CHAT}`,
		]) {
			const html = render(`- [Launch [draft] plan](${destination})\n- next`);
			expect(html).toContain(expected);
			expect(html).toContain(">Launch [draft] plan</a>");
			expect(html).toContain("\n- next");
		}
	});

	it("keeps every other destination as literal text", () => {
		const query = `workspace=${WORKSPACE}&conversation=${CHAT}`;
		for (const source of [
			`[a](https://evil.test/chat?${query})`,
			`[a](${ORIGIN}.evil.test/chat?${query})`,
			`[a](//evil.test/chat?${query})`,
			`[a](javascript:alert)`,
			`[a](/work?${query})`,
			`[a](/chat?${query}&draftSkill=true)`,
			`[a](/chat?workspace=nope&conversation=${CHAT})`,
			`[a](/chat?workspace=${OTHER}&conversation=ws:${WORKSPACE}:${CHAT})`,
			`[a](/chat?workspace=${WORKSPACE})`,
			`![a](/chat?${query})`,
			`<img src="https://evil.test/x.png">`,
		]) {
			const html = render(source);
			expect(html, source).not.toContain("<a");
			expect(html, source).not.toContain("<img");
		}
	});
});
