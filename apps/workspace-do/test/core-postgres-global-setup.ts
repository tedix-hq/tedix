import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { join } from "node:path";
import type { TestProject } from "vite-plus/test/node";

declare module "vite-plus/test" {
	export interface ProvidedContext {
		coreDatabaseUrl: string;
	}
}

/**
 * One migrated Postgres core database for Worker tests that need the real
 * store. It runs in its own process: this module resolves packages for
 * workerd, where the Node Postgres driver does not load.
 */
export default async function setup(project: TestProject) {
	const server = spawn(
		"bun",
		[join(import.meta.dirname, "core-postgres-server.ts")],
		{ stdio: ["pipe", "pipe", "inherit"] },
	);
	const exited = once(server, "exit");
	const url = await Promise.race([
		once(createInterface(server.stdout), "line").then(([line]) => String(line)),
		exited.then(() => {
			throw new Error("The Postgres core fixture exited before it was ready");
		}),
	]);
	project.provide("coreDatabaseUrl", url);
	return async () => {
		server.stdin.end();
		await exited;
	};
}
