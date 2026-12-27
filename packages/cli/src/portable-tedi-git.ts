import { heavyCommand } from "./utility-clamp";

const CREDENTIAL_PATTERN =
	/-----BEGIN (?:OPENSSH |RSA |EC )?PRIVATE KEY-----|\b(?:sk_|ghp_|gho_|ghu_|ghs_|ghr_)[A-Za-z0-9_-]{24,}\b|\bBearer\s+[A-Za-z0-9._~+/-]{24,}\b|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\b(?:password|client_secret|api_key|access_token)\s*[:=]\s*[^\s]{8,}/i;

const LOCAL_GIT_TIMEOUT_MS = 30_000;
export const REMOTE_GIT_LOOKUP_TIMEOUT_MS = 60_000;
export const REMOTE_GIT_TRANSFER_TIMEOUT_MS = 600_000;

export async function runGit(
	args: string[],
	options: {
		env?: Record<string, string | undefined>;
		token?: string;
		stdin?: Blob;
		timeoutMs?: number;
		allowEmptyRefs?: boolean;
	} = {},
): Promise<string> {
	const timeoutMs = options.timeoutMs ?? LOCAL_GIT_TIMEOUT_MS;
	let commandIndex = 0;
	while (args[commandIndex] === "-C" || args[commandIndex] === "-c") {
		commandIndex += 2;
	}
	const command = args[commandIndex];
	const child = Bun.spawn(heavyCommand("git", args, options).flat(), {
		detached: true,
		env: options.env ?? process.env,
		stdin: options.stdin,
		stdout: "pipe",
		stderr: "pipe",
	});
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const deadline = new Promise<never>((_, reject) => {
			timer = setTimeout(() => {
				reject(new Error(`Git ${command} timed out after ${timeoutMs}ms`));
				// Git transport helpers can keep the output pipes open.
				try {
					process.kill(-child.pid, "SIGKILL");
				} catch {
					child.kill("SIGKILL");
				}
			}, timeoutMs);
		});
		const [stdout, stderr, exit] = await Promise.race([
			Promise.all([
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
				child.exited,
			]),
			deadline,
		]);
		if (exit !== 0 && !(options.allowEmptyRefs && exit === 1)) {
			const safeError = options.token
				? stderr.replaceAll(options.token, "[redacted]")
				: stderr;
			throw new Error(`Git ${command} failed: ${safeError.slice(0, 1200)}`);
		}
		return stdout.trim();
	} finally {
		clearTimeout(timer);
	}
}

export function gitBearerEnv(
	token: string,
): Record<string, string | undefined> {
	return {
		...process.env,
		// Command-local config keeps the token out of argv, URLs, and .git/config.
		GIT_CONFIG_COUNT: "1",
		GIT_CONFIG_KEY_0: "http.extraHeader",
		GIT_CONFIG_VALUE_0: `Authorization: Bearer ${token}`,
		GIT_TERMINAL_PROMPT: "0",
	};
}

/** Scan all objects in one batched Git read, including historical commits and tags. */
export async function rejectCredentialHistory(repoDir: string): Promise<void> {
	const child = Bun.spawn(
		heavyCommand("git", [
			"-C",
			repoDir,
			"cat-file",
			"--batch",
			"--batch-all-objects",
		]).flat(),
		{ stdout: "pipe", stderr: "pipe" },
	);
	const errorText = new Response(child.stderr).text();
	const reader = child.stdout.getReader();
	let pending = new Uint8Array(0);
	const pull = async (): Promise<boolean> => {
		const { done, value } = await reader.read();
		if (done || !value) return false;
		const next = new Uint8Array(pending.length + value.length);
		next.set(pending);
		next.set(value, pending.length);
		pending = next;
		return true;
	};
	const truncated = async (detail: string) =>
		new Error(
			`Git cat-file ended inside ${detail}: ${(await errorText).slice(0, 300)}`,
		);
	const header = async (): Promise<string | null> => {
		for (;;) {
			const newline = pending.indexOf(0x0a);
			if (newline >= 0) {
				const line = new TextDecoder().decode(pending.subarray(0, newline));
				pending = pending.subarray(newline + 1);
				return line;
			}
			if (!(await pull())) {
				if (pending.length) throw await truncated("an object header");
				return null;
			}
		}
	};
	const payload = async (size: number, oid: string, type: string) => {
		const decoder = new TextDecoder();
		let tail = "";
		for (let remaining = size; remaining > 0;) {
			while (!pending.length && (await pull()));
			if (!pending.length) throw await truncated(`${type} ${oid}`);
			const chunk = pending.subarray(0, Math.min(remaining, pending.length));
			pending = pending.subarray(chunk.length);
			remaining -= chunk.length;
			const text = tail + decoder.decode(chunk, { stream: true });
			if (CREDENTIAL_PATTERN.test(text)) {
				throw new Error(
					`Artifacts Git contains credential-shaped content in ${type} ${oid}`,
				);
			}
			tail = text.slice(-256);
		}
		if (CREDENTIAL_PATTERN.test(tail + decoder.decode())) {
			throw new Error(
				`Artifacts Git contains credential-shaped content in ${type} ${oid}`,
			);
		}
		while (!pending.length && (await pull()));
		if (!pending.length) throw await truncated(`${type} ${oid}`);
		pending = pending.subarray(1);
	};
	try {
		for (;;) {
			const line = await header();
			if (line === null) break;
			const [oid, type, sizeText] = line.split(" ");
			const size = Number(sizeText);
			if (!oid || !type || !Number.isInteger(size) || size < 0) {
				throw new Error(
					`Git cat-file returned invalid metadata: ${line.slice(0, 200)}`,
				);
			}
			await payload(size, oid, type);
		}
		if ((await child.exited) !== 0) {
			throw new Error(
				`Git cat-file failed: ${(await errorText).slice(0, 300)}`,
			);
		}
	} finally {
		child.kill();
		reader.releaseLock();
	}
}
