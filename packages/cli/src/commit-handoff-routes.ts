import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { UUID } from "./hooks/hook-identifiers";
import { isObject } from "./hooks/hook-json";

export interface HandoffRoute {
	workspace: string;
	organization: string;
	receiverId: string;
	projectId: string;
	repository: string;
	session: string;
	cwd: string;
}

export function readHandoffRoutes(env: NodeJS.ProcessEnv): HandoffRoute[] {
	const path = join(
		env.TEDIX_CONFIG_DIR || join(homedir(), ".tedix"),
		"commit-handoffs.json",
	);
	let value: unknown;
	try {
		value = JSON.parse(readFileSync(path, "utf8"));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	if (!Array.isArray(value) || value.length > 10)
		throw new Error("Invalid commit handoff routes");
	return value.map((row) => {
		if (
			!isObject(row) ||
			![
				"workspace",
				"organization",
				"receiverId",
				"projectId",
				"repository",
				"session",
				"cwd",
			].every((key) => typeof row[key] === "string" && row[key]) ||
			!UUID.test(String(row.projectId)) ||
			!UUID.test(String(row.session)) ||
			!UUID.test(String(row.receiverId))
		)
			throw new Error("Invalid commit handoff route");
		return row as unknown as HandoffRoute;
	});
}

export function writeHandoffReceipt(env: NodeJS.ProcessEnv, key: string): void {
	const dir = join(
		env.TEDIX_CONFIG_DIR || join(homedir(), ".tedix"),
		"commit-handoff-receipts",
	);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const path = join(
		dir,
		`${createHash("sha256").update(key).digest("hex")}.json`,
	);
	const temporary = `${path}.${process.pid}.tmp`;
	writeFileSync(
		temporary,
		JSON.stringify({ key, deliveredAt: new Date().toISOString() }),
		{ mode: 0o600 },
	);
	renameSync(temporary, path);
}

export function handoffDelivered(env: NodeJS.ProcessEnv, key: string): boolean {
	const path = join(
		env.TEDIX_CONFIG_DIR || join(homedir(), ".tedix"),
		"commit-handoff-receipts",
		`${createHash("sha256").update(key).digest("hex")}.json`,
	);
	try {
		return JSON.parse(readFileSync(path, "utf8")).key === key;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}
