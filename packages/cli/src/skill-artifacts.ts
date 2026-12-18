import { codeModeLiteral } from "@tedix/api-contract/utils/code-mode-literal";
import { createHash } from "node:crypto";
import { lstat, mkdir, realpath, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";
import {
	innerFailureMessage,
	resolveCodeResult,
	truncationErrorMessage,
} from "./code-result";
import { readGatewayProjection } from "./gateway-projection";
import type { SkillContext } from "./skill-context";

const artifactPageSchema = z.object({
	artifacts: z.array(
		z.looseObject({
			path: z.string(),
			mimeType: z.string(),
			sizeBytes: z.number(),
		}),
	),
	nextOffset: z.number().int().nullable(),
});

// Escape Windows-only restrictions after checking the original path for traversal.
function windowsArtifactSegment(part: string): string {
	const escape = (character: string) =>
		`%${character.charCodeAt(0).toString(16).toUpperCase()}`;
	const name = part
		.replace(/[<>:"|?*%]/g, escape)
		.replace(/[ .]+$/, (suffix) => Array.from(suffix, escape).join(""));
	return /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(\.|$)/i.test(name)
		? escape(name[0]!) + name.slice(1)
		: name;
}

function artifactPathParts(path: string): string[] {
	const parts = path.split("/");
	if (
		/[\\\x00-\x1f]/.test(path) ||
		parts.some((part) => !part || part === "." || part === "..")
	) {
		throw new Error(`Invalid artifact path ${JSON.stringify(path)}`);
	}
	return process.platform === "win32"
		? parts.map(windowsArtifactSegment)
		: parts;
}

async function artifactDestination(root: string, parts: readonly string[]) {
	let folder = root;
	for (const segment of parts.slice(0, -1)) {
		folder = join(folder, segment);
		await mkdir(folder, { mode: 0o700 }).catch((error) => {
			if (error.code !== "EEXIST") throw error;
		});
		if (!(await lstat(folder)).isDirectory()) {
			throw new Error(`Artifact destination is not a directory: ${folder}`);
		}
	}
	return join(folder, parts[parts.length - 1]!);
}

async function readArtifact(ctx: SkillContext, runId: string, path: string) {
	const input = codeModeLiteral({
		runId,
		path,
		_fields: ["content", "sizeBytes", "sha256"],
	});
	const runCode = (source: string) => ctx.client.runCode(source);
	const result = await resolveCodeResult(
		runCode,
		await runCode(`async () => await skills.get_run_artifact(${input})`),
	);
	if (result.failures) throw new Error(innerFailureMessage(result.failures));
	if (result.truncated) throw new Error(truncationErrorMessage(result));
	const artifact = result.value as {
		content?: unknown;
		sizeBytes?: unknown;
		sha256?: unknown;
	} | null;
	if (
		typeof artifact?.content !== "string" ||
		Buffer.byteLength(artifact.content) !== artifact.sizeBytes ||
		(typeof artifact.sha256 === "string" &&
			createHash("sha256").update(artifact.content).digest("hex") !==
				artifact.sha256)
	) {
		throw new Error(
			`Could not read the complete artifact ${JSON.stringify(path)}`,
		);
	}
	return artifact.content;
}

export async function runSkillArtifacts(ctx: SkillContext, runId: string) {
	const artifacts: z.infer<typeof artifactPageSchema>["artifacts"] = [];
	let offset: number | null = 0;
	while (offset !== null) {
		const page = artifactPageSchema.parse(
			await readGatewayProjection(ctx.client, "skills.list_run_artifacts", {
				runId,
				limit: 25,
				offset,
			}),
		);
		artifacts.push(...page.artifacts);
		if (page.nextOffset !== null && page.nextOffset <= offset)
			throw new Error("Artifact listing did not advance");
		offset = page.nextOffset;
	}

	let savedTo: string | undefined;
	if (ctx.saveDir !== undefined) {
		const paths = artifacts.map(({ path }) => artifactPathParts(path));
		const destination = resolve(ctx.saveDir);
		await mkdir(destination, { recursive: true, mode: 0o700 });
		savedTo = await realpath(destination);
		const destinations = new Map<string, string>();
		for (const [index, parts] of paths.entries()) {
			const file = await artifactDestination(savedTo, parts);
			const existing = await lstat(file).catch((error) => {
				if (error.code !== "ENOENT") throw error;
			});
			if (existing || destinations.has(file)) {
				throw new Error(`Conflicting artifact destination: ${file}`);
			}
			destinations.set(file, artifacts[index]!.path);
		}

		const written: string[] = [];
		for (const [file, path] of destinations) {
			try {
				const content = await readArtifact(ctx, runId, path);
				await writeFile(file, content, { flag: "wx", mode: 0o600 });
				written.push(file);
			} catch (error) {
				const reason = error instanceof Error ? error.message : String(error);
				const saved = written.length
					? `\nAlready saved: ${JSON.stringify(written)}`
					: "";
				throw new Error(
					`Could not save artifact to ${file}: ${reason}${saved}`,
					{ cause: error },
				);
			}
		}
	}
	if (ctx.json) {
		console.log(
			JSON.stringify({ runId, artifacts, ...(savedTo ? { savedTo } : {}) }),
		);
	} else {
		for (const { path, mimeType, sizeBytes } of artifacts) {
			console.log(`${JSON.stringify(path)}\t${sizeBytes} bytes\t${mimeType}`);
		}
		if (!artifacts.length) console.log("No artifacts.");
		if (savedTo)
			console.log(`Saved ${artifacts.length} artifacts to ${savedTo}`);
	}
	return 0;
}
