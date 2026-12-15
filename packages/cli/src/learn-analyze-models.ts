import { spawn } from "node:child_process";
import {
	accessSync,
	constants,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

export type RunModel = (prompt: string) => Promise<string>;

/**
 * The person's own `claude` CLI, headless, without saving a session. It runs
 * with no tools, outside any repository and without user settings, so no
 * memory, project context or hook (decision capture included) joins the call.
 */
export const claudeModel: RunModel = (prompt) => localClaudeModel(prompt);

function localClaudeModel(
	prompt: string,
	timeoutMs = 180_000,
): Promise<string> {
	return new Promise((resolve, reject) => {
		const child = spawn(
			"claude",
			[
				"-p",
				"--model",
				"haiku",
				"--no-session-persistence",
				"--output-format",
				"text",
				"--tools",
				"",
				"--setting-sources",
				"project",
			],
			{
				cwd: tmpdir(),
				stdio: ["pipe", "pipe", "ignore"],
				env: { ...process.env, CLAUDECODE: "", TEDIX_LEARNING_CLASSIFIER: "1" },
			},
		);
		let out = "";
		const timer = setTimeout(() => child.kill(), timeoutMs);
		child.stdout.on("data", (chunk) => {
			out += chunk;
		});
		child.on("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			if (code === 0) resolve(out);
			else reject(new Error(`claude exited ${code}`));
		});
		child.stdin.end(prompt);
	});
}

export function codexArgs(directory: string, output: string): string[] {
	return [
		"exec",
		"--ephemeral",
		"--skip-git-repo-check",
		"--ignore-user-config",
		"--ignore-rules",
		"-s",
		"read-only",
		"-C",
		directory,
		...[
			"memories",
			"hooks",
			"plugins",
			"apps",
			"goals",
			"shell_tool",
			"unified_exec",
			"code_mode_host",
			"multi_agent",
			"browser_use",
			"computer_use",
			"image_generation",
			"view_image",
			"skill_search",
			"tool_suggest",
			"sleep_tool",
		].flatMap((feature) => ["--disable", feature]),
		"-c",
		'model_reasoning_effort="low"',
		"-c",
		"project_doc_max_bytes=0",
		"-o",
		output,
		"-",
	];
}

/**
 * The person's own `codex` CLI, used when `claude` is not installed;
 * ephemeral (no session file), outside any repository, read-only sandbox,
 * user config, rules, hooks, plugins, apps, memories and tools off.
 * Codex has no switch to skip the user's own `~/.codex/AGENTS.md`; those
 * instructions stay on the machine like the prompt does.
 */
export const codexModel: RunModel = (prompt) => localCodexModel(prompt);

async function localCodexModel(prompt: string, timeoutMs = 180_000) {
	const dir = mkdtempSync(join(tmpdir(), "tedix-learn-"));
	const output = join(dir, "answer.md");
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await new Promise<void>((resolve, reject) => {
			const child = spawn("codex", codexArgs(dir, output), {
				cwd: dir,
				stdio: ["pipe", "ignore", "ignore"],
			});
			timer = setTimeout(() => child.kill(), timeoutMs);
			child.on("error", reject);
			child.on("close", (code) => {
				if (code === 0) resolve();
				else reject(new Error(`codex exited ${code}`));
			});
			child.stdin.on("error", reject);
			child.stdin.end(prompt);
		});
		const answer = readFileSync(output, "utf8");
		if (!answer.trim()) throw new Error("codex returned an empty answer");
		return answer;
	} finally {
		clearTimeout(timer);
		rmSync(dir, { recursive: true, force: true });
	}
}

export async function localFeedbackModel(
	prompt: string,
	timeoutMs: number,
	models = {
		available: onPath,
		claude: localClaudeModel,
		codex: localCodexModel,
	},
): Promise<string> {
	if (models.available("claude")) {
		try {
			const answer = await models.claude(prompt, timeoutMs);
			if (/usage limit|(?:hit|reached) your .*limit/i.test(answer))
				throw new Error("Claude feedback model reached its usage limit");
			return answer;
		} catch (error) {
			if (!models.available("codex")) throw error;
		}
	}
	if (models.available("codex")) return models.codex(prompt, timeoutMs);
	throw new Error("Feedback needs a local Claude or Codex CLI");
}

export function onPath(
	command: string,
	env = process.env,
	platform = process.platform,
): boolean {
	const names =
		platform === "win32"
			? [command, `${command}.exe`, `${command}.cmd`]
			: [command];
	for (const directory of (env.PATH ?? "").split(delimiter)) {
		for (const name of names) {
			try {
				const file = join(directory, name);
				if (!statSync(file).isFile()) continue;
				accessSync(file, constants.X_OK);
				return true;
			} catch {
				// Missing or not executable.
			}
		}
	}
	return false;
}

export function localModel(
	has: (command: string) => boolean = (c) => onPath(c),
): { name: "claude" | "codex"; run: RunModel } | null {
	if (has("claude")) return { name: "claude", run: claudeModel };
	if (has("codex")) return { name: "codex", run: codexModel };
	return null;
}
