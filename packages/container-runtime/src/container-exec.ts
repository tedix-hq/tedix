export type SandboxCommand = readonly [string, ...string[]] | string[];

export interface SandboxExecOptions {
	cwd?: string;
	env?: Record<string, string>;
	timeout?: number;
}

export const DEFAULT_MAX_BYTES = 16 * 1024 * 1024;

// Use the size of the open file so appends during the read don't move the tail.
const READ_FILE_TAIL_SCRIPT = `
const { constants, openSync, closeSync, fstatSync, readSync } = require("node:fs");
const [path, limit] = process.argv.slice(1);
const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
try {
  const stat = fstatSync(fd);
  if (!stat.isFile()) throw new Error("Expected a regular file");
  const bytes = stat.size;
  const tail = Buffer.alloc(Math.min(bytes, Number(limit)));
  const start = bytes - tail.length;
  let offset = 0;
  while (offset < tail.length) {
    const count = readSync(fd, tail, offset, tail.length - offset, start + offset);
    if (count === 0) throw new Error("File shrank during tail read");
    offset += count;
  }
  process.stdout.write(JSON.stringify({
    text: new TextDecoder().decode(tail),
    bytes,
    truncated: start > 0,
  }));
} finally {
  closeSync(fd);
}`;

export async function commandOutput(
	container: Container,
	command: string[],
	options: ContainerExecOptions = {},
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
	const output = await (await container.exec(command, options)).output();
	const decoder = new TextDecoder();
	return {
		exitCode: output.exitCode,
		stdout: decoder.decode(output.stdout),
		stderr: decoder.decode(output.stderr),
	};
}

export async function readFileTail(
	container: Container,
	path: string,
	limit: number,
): Promise<{ text: string; bytes: number; truncated: boolean }> {
	const result = await commandOutput(
		container,
		["node", "-e", READ_FILE_TAIL_SCRIPT, "--", path, String(limit)],
		{ signal: AbortSignal.timeout(10_000) },
	);
	if (result.exitCode !== 0)
		throw new Error(result.stderr || "File tail read failed");
	return JSON.parse(result.stdout);
}
