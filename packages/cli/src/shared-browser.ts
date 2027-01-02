import { createInterface } from "node:readline";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ClaimSharedBrowserCallsInputSchema } from "@tedix/api-contract/schemas/machine-tool-calls";
import { BrowserCallSchema } from "@tedix/api-contract/schemas/machine-tool-inputs";
import * as z from "zod";
import { dispatcherReporterId } from "./dispatcher-health";
import { desktopBrowser } from "./machine-browser";
import { machineToolsIdentity } from "./machine-tools-identity";
import {
	appendMachineToolAudit,
	machineToolAuditPath,
	machineToolsPaused,
} from "./machine-tools-audit";
import {
	createMachineToolsLoop,
	machineToolConnection,
	openMachineSocket,
} from "./machine-tools-loop";
import type { MachineToolHandler } from "./machine-tool-handlers";
import { parseRunnerPolicyResult } from "./runner-policy-client";

const shareSchema = ClaimSharedBrowserCallsInputSchema.shape.share.extend({
	channel: z.enum(["stable", "nightly", "local"]),
});
type Share = z.infer<typeof shareSchema>;

export function sharedBrowserHandler(
	current: () => Share | undefined,
	run: MachineToolHandler,
): MachineToolHandler {
	return async (input, context) => {
		const share = current();
		if (
			!share ||
			context?.commandSession !== share.chat ||
			BrowserCallSchema.shape.requestedBy.safeParse(context.requestedBy).data
				?.id !== share.tedi ||
			(input.action !== "list" &&
				(typeof input.tab !== "string" || !share.tabs.includes(input.tab)))
		)
			throw Error("Share this tab in the current chat first.");
		const result = await run(input, context);
		if (input.action !== "list") return result;
		const { tabs } = JSON.parse(result);
		return JSON.stringify({
			tabs: tabs.filter(
				(t: { tab: string; sharedByPerson: boolean }) =>
					t.sharedByPerson && current()?.tabs.includes(t.tab),
			),
		});
	};
}

// One Desktop chat in an organization other than the general runner's.
// No checkout, device key, terminal, dispatch or command handler is installed.
export async function serveSharedBrowser(scope: string[]) {
	const env = process.env;
	const organization = scope[scope.indexOf("--organization") + 1]!;
	const workspace = scope[scope.indexOf("--workspace") + 1]!;
	const enabled = () => {
		const identity = machineToolsIdentity(env);
		return (
			identity.write &&
			identity.serving?.workspace === workspace &&
			identity.serving.organization !== organization
		);
	};
	if (!enabled()) return 1;
	const pipe = createInterface({ input: process.stdin });
	const stop = new AbortController();
	let current: Share | undefined;
	const close = () => {
		current = undefined;
		stop.abort();
	};
	pipe.once("close", close);
	process.once("SIGTERM", close);
	const lines = pipe[Symbol.asyncIterator]();
	const initial = await lines.next();
	if (initial.done) return 0;
	const first = shareSchema.parse(JSON.parse(initial.value));
	if (stop.signal.aborted) return 0;
	current = first;
	const configDir = env.TEDIX_CONFIG_DIR || join(homedir(), ".tedix");
	const paused = () =>
		stop.signal.aborted || machineToolsPaused(configDir) || !enabled();
	const call = machineToolConnection(scope, organization);
	const reporterId = dispatcherReporterId(env) + "-" + first.channel;
	const machineName =
		"Shared browser " + first.channel + " " + reporterId.slice(0, 10);
	const report = (running: boolean) =>
		call("tedis.report_dispatcher_health", {
			reporterId,
			executor: "supervisor",
			lane: "shared-browser",
			machineName,
			machineTools: running ? ["browser_tab"] : [],
			running,
			observedAt: new Date().toISOString(),
			lastAdmissionAt: null,
			topReason: null,
		});
	let wake = new AbortController();
	const loop = createMachineToolsLoop({
		machineName,
		reporterId,
		claim: async (input) => {
			const share = current;
			if (!share || paused()) return { calls: [] };
			return call("tedis.claim_shared_browser_calls", {
				...input,
				connectOnly: true,
				share: { chat: share.chat, tedi: share.tedi, tabs: share.tabs },
			});
		},
		handlers: {
			browser_tab: sharedBrowserHandler(
				() => current,
				desktopBrowser(organization, homedir(), first.channel),
			),
		},
		paused,
		openSocket: openMachineSocket,
		sharedBrowserTabs: () => (paused() ? undefined : current?.tabs),
		onConnectionClosed: () => wake.abort(),
		onRunningChange: (newest) => {
			if (newest === undefined) wake.abort();
		},
		log: () => {},
		audit: (record) =>
			appendMachineToolAudit(machineToolAuditPath(configDir), record),
	});
	void (async () => {
		for await (const line of lines) {
			const next = shareSchema.parse(JSON.parse(line));
			if (
				next.chat !== first.chat ||
				next.channel !== first.channel ||
				next.tedi !== first.tedi
			)
				return close();
			current = next;
			loop.updateSharedBrowserTabs();
		}
	})().catch(close);
	let registered = false;
	try {
		let refresh = 0;
		while (!paused()) {
			if (Date.now() >= refresh) {
				const policy = parseRunnerPolicyResult(
					await call("tedis.get_runner_policy", {}),
				);
				if (!policy || policy.policy.machineWriteMode === "off" || paused())
					return 1;
				await report(true);
				registered = true;
				refresh = Date.now() + 60_000;
			}
			if (paused()) break;
			wake = new AbortController();
			const ms = await loop.cycle();
			await delay(Math.min(ms, 60000), undefined, {
				signal: AbortSignal.any([stop.signal, wake.signal]),
			}).catch(() => {});
		}
		return 0;
	} finally {
		close();
		pipe.close();
		loop.close();
		process.off("SIGTERM", close);
		if (registered) await report(false);
	}
}
