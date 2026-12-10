import { expect, it, vi } from "vite-plus/test";
import { sendArtifactsCommit } from "./artifacts-git-push";

const base = "a".repeat(40);
const next = "b".repeat(40);
const packet = (text: string) =>
	(text.length + 4).toString(16).padStart(4, "0") + text;

async function send(lines: string[]) {
	const fetcher = vi.fn<typeof fetch>(async (_url, init = {}) => {
		if (init.method === "GET")
			return new Response(
				packet("# service=git-receive-pack\n") +
					"0000" +
					lines.map(packet).join("") +
					"0000",
				{
					headers: {
						"Content-Type": "application/x-git-receive-pack-advertisement",
					},
				},
			);
		throw new Error("Unexpected publication");
	});
	const pack = new Uint8Array(32);
	pack.set(new TextEncoder().encode("PACK"));
	const result = sendArtifactsCommit({
		remote: `https://${"a".repeat(32)}.artifacts.cloudflare.net/git/test/theme.git`,
		targetRef: "refs/heads/main",
		expectedOldOid: base,
		commitOid: next,
		pack,
		maxPackBytes: 32,
		authorization: "Bearer fixture",
		deadlineAt: Date.now() + 20_000,
		fetcher,
	});
	return { result, fetcher };
}

it("does not publish when the remote ref moved off the expected base", async () => {
	const { result, fetcher } = await send([
		`${base} HEAD\0report-status\n`,
		`${next} refs/heads/main\n`,
	]);
	await expect(result).resolves.toEqual({
		kind: "rejected",
		reason: "base_changed",
	});
	expect(fetcher).toHaveBeenCalledOnce();
});
