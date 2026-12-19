import { env } from "cloudflare:workers";
import { abortAllDurableObjects } from "cloudflare:test";
import { getWorkspace } from "@cloudflare/computer";
// The Vitest Workers pool fetches a Durable Object's dynamic import() over its
// module runner socket, and concurrent cold imports share one pending fetch.
// A second workspace object awaiting the first one's fetch is refused as
// cross-object I/O and its exec never settles. Deployed Workers load bundled
// chunks without I/O, so load the lazy shell backend once here.
import "@cloudflare/computer/backends/worker-shell";
import { expect, it, vi } from "vite-plus/test";
import {
	ScopedComputerWorkspace,
	computerWorkspaceScope,
	type ComputerWorkspaceScope,
} from "../src/computer-workspace-scope";
import type { TediComputerWorkspaceDO } from "../src/computer-workspace-do";

const bindings = env as unknown as {
	TEDI_COMPUTER_WORKSPACE: DurableObjectNamespace<TediComputerWorkspaceDO>;
};

const identity = {
	ownerId: "owner-test",
	tediId: "tedi-test",
	scope: "conversation-test",
};

async function open(name: string) {
	const stub = bindings.TEDI_COMPUTER_WORKSPACE.getByName(name);
	await stub.initialize(identity);
	return getWorkspace(stub);
}

function scoped(scope: ComputerWorkspaceScope, ownerId = crypto.randomUUID()) {
	return new ScopedComputerWorkspace(
		bindings.TEDI_COMPUTER_WORKSPACE,
		bindings,
		scope,
		ownerId,
		async () => identity.tediId,
	);
}

it("preserves scoped files and immutable identity across DO restart", async () => {
	const name = crypto.randomUUID();
	{
		using first = await open(name);
		await first.fs.writeFile("/workspace/note.txt", "survives restart");
	}
	await abortAllDurableObjects();
	const stub = bindings.TEDI_COMPUTER_WORKSPACE.getByName(name);
	// Await RPC thenables before passing their rejections to Vitest.
	await expect(
		(async () =>
			await stub.initialize({ ...identity, tediId: "other-tedi" }))(),
	).rejects.toThrow("identity cannot change");
	await expect(
		(async () =>
			await stub.initialize({ ...identity, scope: "other-conversation" }))(),
	).rejects.toThrow("identity cannot change");
	using recovered = await getWorkspace(stub);
	expect(await recovered.fs.readFile("/workspace/note.txt", "utf8")).toBe(
		"survives restart",
	);
});

it("isolates concurrent workspace RPC clients and their Worker shell callbacks", async () => {
	const name = crypto.randomUUID();
	using a = await open(`${name}:a`);
	using b = await open(`${name}:b`);
	await Promise.all([
		a.fs.writeFile("/workspace/input.txt", "alpha"),
		b.fs.writeFile("/workspace/input.txt", "beta"),
	]);
	const [left, right] = await Promise.all([
		a.runtime.exec("cat /workspace/input.txt > /workspace/output.txt", {
			backend: "isolate",
		}),
		b.runtime.exec("cat /workspace/input.txt > /workspace/output.txt", {
			backend: "isolate",
		}),
	]);
	using aExecution = left;
	using bExecution = right;
	await Promise.all([aExecution.result(), bExecution.result()]);
	expect(await b.fs.readFile("/workspace/output.txt", "utf8")).toBe("beta");
	await b.fs.rm("/workspace/output.txt");
	expect(await a.fs.readFile("/workspace/output.txt", "utf8")).toBe("alpha");
}, 30_000);

it("keeps returned streams and execution handles usable after client disposal", async () => {
	const client = await open(crypto.randomUUID());
	await client.fs.writeFile("/workspace/input.txt", "transfer survives");
	const stream = await client.fs.readFile("/workspace/input.txt");
	using handle = await client.runtime.exec("cat /workspace/input.txt", {
		backend: "isolate",
		encoding: "utf8",
	});
	client[Symbol.dispose]();
	expect(await new Response(stream).text()).toBe("transfer survives");
	expect((await handle.result()).stdout).toBe("transfer survives");
}, 30_000);

it("routes shell Git -C and native Git RPC to the same isolated repository", async () => {
	const name = crypto.randomUUID();
	using a = await open(`${name}:a`);
	using b = await open(`${name}:b`);
	await a.fs.mkdir("/workspace/repo", { recursive: true });
	await b.fs.mkdir("/workspace/repo", { recursive: true });
	await a.fs.writeFile("/workspace/repo/only-a.txt", "native git");
	using execution = await a.runtime.exec(
		"git -C /workspace/repo init && git -C /workspace/repo add only-a.txt",
		{ backend: "isolate" },
	);
	await execution.result();
	const files = await a.git.cli({ argv: ["ls-files"], cwd: "/workspace/repo" });
	expect(files.stdout).toContain("only-a.txt");
	await expect(
		(async () => await b.fs.stat("/workspace/repo/.git"))(),
	).rejects.toThrow("no such path");
}, 30_000);

it("streams large binary files through the scoped workspace RPC into durable chunks", async () => {
	const { workspace } = scoped(
		computerWorkspaceScope({ sessionKey: "repo-stream" }),
	);
	const chunk = new Uint8Array(64 * 1024).fill(255);
	let produced = 0;
	await workspace.writeFileStream(
		"repo/large.bin",
		new ReadableStream<Uint8Array>({
			pull(controller) {
				if (produced++ === 80) controller.close();
				else controller.enqueue(chunk);
			},
		}),
	);
	const bytes = await workspace.readFileBytes("repo/large.bin");
	expect(bytes).toHaveLength(80 * chunk.byteLength);
	expect(bytes?.every((byte) => byte === 255)).toBe(true);
});

it("shares files between native tools and Code Mode only for the same owner and scope", async () => {
	const owner = crypto.randomUUID();
	const scope = computerWorkspaceScope({ sessionKey: "chat/a" });
	const native = scoped(scope, owner);
	// Code Mode also supplies environment metadata; scratch storage must ignore it.
	const codeScope = { ...scope, environment: null };
	const code = scoped(codeScope, owner);
	const otherChat = scoped(
		computerWorkspaceScope({ sessionKey: "chat:a" }),
		owner,
	);
	const otherOwner = scoped(scope);

	await code.workspace.writeFile("input.txt", "scoped content");
	await native.tools().exec!.execute!(
		{ command: "cat /workspace/input.txt > /workspace/result.txt" },
		{ toolCallId: "native-test", messages: [], context: undefined },
	);
	expect(await code.workspace.readFile("result.txt")).toBe("scoped content");
	expect(await otherChat.workspace.readFile("result.txt")).toBeNull();
	expect(await otherOwner.workspace.readFile("result.txt")).toBeNull();
}, 30_000);

it("applies the native Git network policy in the Worker shell", async () => {
	const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
		throw new Error("Git network policy was bypassed");
	});
	try {
		using client = await open(crypto.randomUUID());
		using execution = await client.runtime.exec(
			"git clone https://git.invalid/repo.git /workspace/repo",
			{ backend: "isolate", encoding: "utf8" },
		);
		expect(await execution.result()).toMatchObject({
			exitCode: 126,
			stderr: expect.stringContaining("subcommand_not_allowed"),
		});
		expect(fetch).not.toHaveBeenCalled();
	} finally {
		fetch.mockRestore();
	}
}, 30_000);

it("clones through the typed workspace-owner RPC into only the selected scope", async () => {
	// A self-contained Git pack generated from a one-file fixture repository.
	const commit = "0c2b7e7b306ef579f7051b08f1b88a105d6c0973";
	const packfile = Uint8Array.from(
		atob(
			"UEFDSwAAAAIAAAADmAp4nJXLQQoCMQxA0X1PkQsoSWraKYi48h7tmOCAZaRmYI7vQi/g7i/e96EKnIykzFxP3GxqsSBHuqesGVWURSxaizWHuvljHXBbdt+Gwtm+cdW99tdTj65vvwDlqbAkQoIDJsQwr70v7vr/GX4ufAA6AzQspQJ4nDM0MDAzMVEIcnV08XXVy01hSKk+Wi5wwUKCo9xpf9nUqgUHX3sJAgDM3Az0PXicS87Jz0tNUUiqLEkt5gIAI1oEx3BGwim9hWMAdOCxXVrkdbded/vr",
		),
		(character) => character.charCodeAt(0),
	);
	const packet = (text: string) =>
		(new TextEncoder().encode(text).length + 4).toString(16).padStart(4, "0") +
		text;
	const advertisement =
		packet("# service=git-upload-pack\n") +
		"0000" +
		packet(`${commit} HEAD\0side-band-64k symref=HEAD:refs/heads/main\n`) +
		packet(`${commit} refs/heads/main\n`) +
		"0000";
	const fetch = vi
		.spyOn(globalThis, "fetch")
		.mockImplementation(async (input) => {
			const url =
				typeof input === "string"
					? input
					: input instanceof URL
						? input.href
						: input.url;
			if (
				url ===
				"https://git.example.test/repo.git/info/refs?service=git-upload-pack"
			) {
				return new Response(advertisement, {
					headers: {
						"content-type": "application/x-git-upload-pack-advertisement",
					},
				});
			}
			if (url === "https://git.example.test/repo.git/git-upload-pack") {
				return new Response(
					new Blob([
						packet("NAK\n"),
						(packfile.length + 5).toString(16).padStart(4, "0"),
						new Uint8Array([1]),
						packfile,
						"0000",
					]),
					{
						headers: { "content-type": "application/x-git-upload-pack-result" },
					},
				);
			}
			throw new Error(`Unexpected fixture request: ${url}`);
		});
	try {
		const owner = crypto.randomUUID();
		const a = scoped(computerWorkspaceScope({ sessionKey: "clone-a" }), owner);
		const b = scoped(computerWorkspaceScope({ sessionKey: "clone-b" }), owner);
		await a.git.clone({
			url: "https://git.example.test/repo.git",
			dir: "/workspace/repo",
			ref: "main",
			depth: 0,
		});
		expect(await a.workspace.readFile("repo/README.md")).toBe("cloned bytes\n");
		expect(await b.workspace.readFile("repo/README.md")).toBeNull();
	} finally {
		fetch.mockRestore();
	}
}, 30_000);

it("guards owner-side rollback across RPC clients and a workspace restart", async () => {
	const name = crypto.randomUUID();
	const stub = bindings.TEDI_COMPUTER_WORKSPACE.getByName(name);
	let previousContent: string | null;
	{
		using client = await open(name);
		await client.fs.writeFile("/workspace/note.txt", "prior");
		({ previousContent } = await stub.writeReversibleFile(
			"note.txt",
			"approved",
		));
		await client.fs.writeFile("/workspace/note.txt", "newer");
		await expect(
			(async () =>
				await stub.restoreFile("note.txt", "approved", previousContent))(),
		).rejects.toThrow("workspace_rollback_conflict");
		expect(await client.fs.readFile("/workspace/note.txt", "utf8")).toBe(
			"newer",
		);
		await client.fs.writeFile("/workspace/note.txt", "approved");
	}
	await abortAllDurableObjects();
	const recovered = bindings.TEDI_COMPUTER_WORKSPACE.getByName(name);
	await recovered.restoreFile("note.txt", "approved", previousContent);
	using restarted = await getWorkspace(recovered);
	expect(await restarted.fs.readFile("/workspace/note.txt", "utf8")).toBe(
		"prior",
	);
});
