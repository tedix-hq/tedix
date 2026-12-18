/**
 * Computer owns the durable DO-SQLite workspace, native Git, and isolate shell.
 * Pi and Code Mode consume Computer-compatible paths rooted at /workspace;
 * native Computer tools use absolute paths. Canonical identity and artifacts
 * live in D1, Artifacts, and R2; full Linux execution uses workstation leases.
 */

import { Workspace as WorkspaceVfs } from "@cloudflare/computer";
import type { WorkerShellBackend } from "@cloudflare/computer/backends/worker-shell";
import { createCloudflareObserver } from "@cloudflare/computer/observe/cloudflare";
import {
	createExecTool,
	type ExecToolOutput,
	type WorkspaceLike,
} from "@cloudflare/computer/tools";
import { createAITools } from "@cloudflare/computer/tools/ai-sdk";
import { withDynamicWorkerLoaderDiagnostics } from "@tedix/tedi-codemode-core/model-authored-code-loader";
import { tracing } from "@tedix/worker-kit/tracing";
import type { ToolSet } from "ai";
import { z } from "zod";
import { createGovernedComputerGitClient } from "./computer-git-policy";
import { createPrivacySafeComputerObserver } from "./computer-observer";
import { computerReadToolModelOutput } from "./computer-read-model-output";
import { lazyWorkerShellBackend } from "./lazy-worker-shell-backend";
import {
	ensureVfsDirectory,
	type ComputerWorkspaceSurface,
} from "./workspace-fs";
import {
	R2_MOUNT_ROOT,
	r2IdentityMount,
	type R2IdentityMountSource,
} from "./workspace-r2-mount";

export const COMPUTER_ISOLATE_BACKEND_ID = "isolate";

/** Storage surface the VFS needs — structurally `ctx.storage`. */
export type WorkspaceVfsStorage = ConstructorParameters<
	typeof WorkspaceVfs
>[0]["storage"];

type WorkerShellBackendOptions = ConstructorParameters<
	typeof WorkerShellBackend
>[0];

export type TediComputerExecution = Pick<
	WorkerShellBackendOptions,
	"ctx" | "loader" | "workspace"
>;

/** Construct the DO-SQLite workspace and its canonical isolate backend. */
export function createTediWorkspaceVfs(
	storage: WorkspaceVfsStorage,
	opts?: {
		execution?: TediComputerExecution;
		identityMount?: R2IdentityMountSource;
	},
): WorkspaceVfs {
	return new WorkspaceVfs({
		storage,
		git: createGovernedComputerGitClient(),
		...(opts?.execution
			? {
					backends: [
						lazyWorkerShellBackend({
							...opts.execution,
							loader: opts.execution.loader
								? withDynamicWorkerLoaderDiagnostics(opts.execution.loader, {
										surface: "tedi_workspace_shell",
										reason: "tedi_workspace_shell_invocation",
									})
								: opts.execution.loader,
							// Make the release's default-deny policy structural at our
							// integration seam, rather than relying on an upstream default.
							egress: { mode: "none" },
							id: COMPUTER_ISOLATE_BACKEND_ID,
						}),
					],
				}
			: {}),
		observer: createPrivacySafeComputerObserver(
			createCloudflareObserver({ tracing }),
		),
		...(opts?.identityMount
			? { mounts: { [R2_MOUNT_ROOT]: r2IdentityMount(opts.identityMount) } }
			: {}),
	});
}

/** Native Computer tools with Tedix path, policy, and facet boundaries. */
export function createTediComputerTools(ws: ComputerWorkspaceSurface): ToolSet {
	const fs = ws.fs;
	// The native FileStore mkdirs before writing. Existing directories beside
	// the read-only identity mount must be an idempotent operation.
	const workspace: WorkspaceLike & Pick<ComputerWorkspaceSurface, "runtime"> = {
		fs: {
			stat: fs.stat.bind(fs),
			readFile: fs.readFile.bind(fs),
			writeFile: fs.writeFile.bind(fs),
			mkdir: (path, options) => ensureVfsDirectory(fs, path, options),
			rm: fs.rm.bind(fs),
			find: fs.find.bind(fs),
			grep: fs.grep.bind(fs),
			readdir: fs.readdir.bind(fs),
		},
		// Only `exec` crosses this surface. Computer 0.5 validates `exec`
		// backends against `runtime.backends()` when the runtime exposes it;
		// the isolate backend is ours to declare, as before.
		runtime: { exec: ws.runtime.exec.bind(ws.runtime) },
	};
	const execBackends = {
		[COMPUTER_ISOLATE_BACKEND_ID]: {
			description:
				"Cloudflare Computer just-bash sandbox over the durable workspace. " +
				"Use it for text processing, file traversal, and Git inspection. " +
				"It has no network access or native processes; use governed HTTP capabilities for network reads and the Computer container workstation for full repository commands.",
		},
	};
	const tools = createAITools({
		workspace,
		read: {
			includeLineNumbers: true,
			maxBytes: 65_536,
			maxLines: 1_000,
		},
		exec: { backends: execBackends },
	});
	const nativeGrep = tools.grep!;
	const nativeRead = tools.read!;
	const nativeExec = tools.exec!;
	if (nativeGrep.type === "provider")
		throw new Error("Computer grep must be a function tool");
	if (nativeExec.type === "provider")
		throw new Error("Computer exec must be a function tool");
	return {
		...tools,
		grep: {
			...nativeGrep,
			description:
				"Search workspace text. query is literal by default; set regex: true for regular expressions, including alternation such as ledger|preview. Results include paths and line numbers and can include surrounding lines.",
		},
		read: {
			...nativeRead,
			toModelOutput: computerReadToolModelOutput,
		},
		exec: {
			...nativeExec,
			description:
				"Run shell commands over your durable workspace (default cwd: /workspace). Use pipelines, text processing, file traversal, and local Git, including git -C. This sandbox has no network access or native processes. Use governed HTTP tools for network reads; open_computer selects full Linux for installed software, builds, tests, or full repository validation. Output is bounded; narrow large queries.",
			inputSchema: z.object({
				command: z
					.string()
					.min(1)
					.describe(
						"Shell command, for example: grep -n TODO /workspace/repo/src/main.ts",
					),
				cwd: z
					.string()
					.optional()
					.describe("Working directory; defaults to /workspace."),
				env: z
					.record(z.string(), z.string())
					.optional()
					.describe("Environment variables for this command."),
			}),
			execute: async (input, options) => {
				const handles = new Set<{ [Symbol.dispose](): void }>();
				const ownedExec = createExecTool({
					backends: execBackends,
					maxBytes: 65_536,
					workspace: {
						runtime: {
							exec: async (command, execOptions) => {
								const handle = await ws.runtime.exec(command, execOptions);
								handles.add(handle);
								return handle;
							},
						},
					},
				});
				try {
					// The terminal native object is transferable across the facet RPC boundary.
					let terminal: ExecToolOutput | undefined;
					for await (const event of ownedExec.execute!(
						input,
						options,
					) as AsyncIterable<ExecToolOutput>)
						terminal = event;
					return terminal;
				} finally {
					for (const handle of handles) handle[Symbol.dispose]();
				}
			},
		},
	};
}
