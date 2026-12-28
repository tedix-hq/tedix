import { computer } from "@/lib/this-computer";
import {
	BracketsCurly,
	ChatCircle,
	Code,
	Cube,
	Cursor,
	Terminal,
} from "@phosphor-icons/react";
import { useState } from "react";
import { Button } from "@/components/kumo/button";
import { Loader } from "@/components/kumo/loader";
import {
	EXECUTOR_NAMES,
	TOOL_APPS,
	type PanelCommand,
} from "@/lib/desktop-panel";
import {
	namedAgentTool,
	runnerFor,
	tedixAccountSummary,
	toolView,
} from "@/lib/desktop-panel-agents";
import { tasksToggleCommand } from "@/lib/desktop-panel-fixes";
import { plainUsage } from "@/lib/desktop-panel-setup";
import type {
	DesktopShellApi,
	PanelState,
	RunnerRow,
	ToolRow,
} from "@/lib/desktop-shell";
import { formatDateTime } from "@/lib/time";
import type { AgentStatusRowModel } from "./desktop-agent-status-row";
import {
	FailNote,
	PanelButton,
	PanelToggle,
	ReadyMark,
	runPanelCommand,
} from "./desktop-settings-panel-parts";

const TOOL_ICON: Record<string, React.ComponentType<{ size?: number }>> = {
	claude: ChatCircle,
	codex: BracketsCurly,
	t3: Terminal,
	cursor: Cursor,
	antigravity: Cursor,
	devin: Cube,
	opencode: Code,
};

export function runnerStatusRow(
	api: DesktopShellApi,
	runner: RunnerRow,
): AgentStatusRowModel {
	const name = EXECUTOR_NAMES[runner.executor];
	return {
		key: `runner:${runner.executor}`,
		icon: Terminal,
		title: name ?? "Other tool",
		lines: [],
		controls: [
			<span className="inline-flex items-center gap-2" key="tasks">
				<span className="type-tedix-body text-kumo-subtle">
					Allow on this {computer}
				</span>
				<PanelToggle
					checked={runner.enabled}
					label={`Let ${name ?? "this tool"} do assigned work on this ${computer}`}
					onChange={(on) =>
						void api.set(runner.index, "enabled", on).catch(() => {})
					}
				/>
			</span>,
		],
	};
}

function RemoveTedixButton({
	tool,
	api,
}: {
	tool: { id: string; name: string };
	api: DesktopShellApi;
}) {
	const [busy, setBusy] = useState(false);
	const label = `Remove Tedix from ${tool.name}`;
	return (
		<Button
			aria-label={label}
			disabled={busy}
			loading={busy}
			onClick={() => {
				setBusy(true);
				void api
					.setup("remove", tool.id)
					.catch(() => {})
					.finally(() => setBusy(false));
			}}
			size="sm"
			title={label}
			variant="ghost"
		>
			Remove Tedix
		</Button>
	);
}

function CancelButton({
	api,
	command,
}: {
	api: DesktopShellApi;
	command: PanelCommand;
}) {
	const [busy, setBusy] = useState(false);
	return (
		<Button
			disabled={busy}
			loading={busy}
			onClick={() => {
				setBusy(true);
				void runPanelCommand(api, command)
					.catch(() => {})
					.finally(() => setBusy(false));
			}}
			size="sm"
			variant="ghost"
		>
			Cancel
		</Button>
	);
}

export function toolStatusRow(
	state: PanelState,
	api: DesktopShellApi,
	tool: ToolRow,
): AgentStatusRowModel {
	const named = namedAgentTool(tool);
	const view = toolView(state, named);
	const runner = runnerFor(state, named);
	const sub =
		named.account === "signed-out" && named.canSignInAccount && view.sub
			? "You’ll need to sign in first."
			: view.sub;
	const enrollment = state.setup.steps[`run:${named.executor}`];
	const on = Boolean(runner?.enabled);
	const limit = on ? state.setup.routing?.limits?.[named.executor] : undefined;
	const report = on ? state.setup.routing?.usage?.[named.executor] : undefined;
	const usageText = report ? plainUsage(report.text, named.name) : "";
	const usage = usageText ? { text: usageText, near: report?.near } : undefined;
	const identity = tedixAccountSummary(
		named.tedixAccount,
		state.setup.app.state === "in" ? state.setup.app.email : "",
	);
	const app = TOOL_APPS[named.id];
	const codex =
		named.id === "codex" && named.found === "found" && state.setup.chatGpt;
	const probe = codex ? state.setup.steps["check:codex"] : undefined;
	const action =
		view.action?.recheck && named.id !== "codex" ? undefined : view.action;
	const localPlugin =
		named.tedix === "added"
			? named.enabled
				? "Local Tedix plugin installed"
				: "Local Tedix plugin disabled"
			: named.tedix === "missing"
				? "Local Tedix plugin missing"
				: named.tedix === "checking"
					? "Checking local plugin…"
					: "Couldn’t check installed plugins";
	const lines: React.ReactNode[] = [
		codex ? (
			<div key="codex">
				<div>
					{named.desktop
						? "Codex installed in ChatGPT"
						: "Codex command-line tool installed"}{" "}
					·{" "}
					{named.account === "signed-in"
						? "Signed in"
						: named.account === "signed-out"
							? "Signed out"
							: "Couldn’t check sign-in"}
				</div>
				<div
					aria-live="polite"
					className={probe?.done ? "font-medium" : undefined}
				>
					{probe?.working ??
						probe?.error ??
						probe?.done ??
						"Tedix workspace plugin unverified"}
				</div>
				<div>
					{localPlugin}
					{named.version ? " · " + named.version : ""}
				</div>
				{named.tedixAccount && <div>{identity.text}</div>}
			</div>
		) : (
			<div key="identity">{identity.text}</div>
		),
		!identity.mismatch && named.grant?.lastSuccessfulCallAt ? (
			<div key="call">
				Last successful call:{" "}
				{formatDateTime(new Date(named.grant.lastSuccessfulCallAt))}
			</div>
		) : null,
		<div key="state">
			{view.working ? (
				<span className="inline-flex items-center gap-1.5">
					<Loader size="sm" />
					{view.working}
				</span>
			) : codex && named.tedix === "unknown" ? (
				limit || usage?.text || null
			) : limit ? (
				limit
			) : usage ? (
				<span>
					<div>{usage.text}</div>
					{sub ? <div>{sub}</div> : null}
				</span>
			) : (
				[named.bothInstalled ? "Connects the desktop app." : "", sub]
					.filter(Boolean)
					.join(" ")
			)}
		</div>,
		enrollment && state.setup.signInLeftOut ? (
			<div key="left-out">{state.setup.signInLeftOut}</div>
		) : null,
	].filter(Boolean);
	const controls: React.ReactNode[] = [
		codex && (
			<Button
				key="probe"
				size="sm"
				variant="outline"
				disabled={Boolean(probe?.working)}
				onClick={() => void api.setup("check", "codex").catch(() => {})}
			>
				Check plugin
			</Button>
		),
		(named.id === "codex" || named.id === "claude") && (
			<Button
				key="account"
				onClick={() => void api.pickAccount(named.id as "codex" | "claude")}
				size="sm"
				variant="ghost"
			>
				Choose Tedix account…
			</Button>
		),
		view.cancel && (
			<CancelButton api={api} command={view.cancel} key="cancel" />
		),
		named.found === "found" &&
			named.tedix === "added" &&
			named.connection === "signed-in" &&
			named.readVerified &&
			!view.working &&
			!action && (
				<Button
					key="verify"
					onClick={() => void api.setup("verify", named.id).catch(() => {})}
					size="sm"
					variant="ghost"
				>
					Check account
				</Button>
			),
		view.ready ? (
			<ReadyMark
				key="ready"
				label={codex ? "Local plugin ready" : limit ? "Connected" : "Ready"}
			/>
		) : action ? (
			<PanelButton
				api={api}
				// Running tasks does not need Connect, so it steps back.
				desc={runner || view.working ? action : { ...action, kind: "quiet" }}
				key="action"
			/>
		) : null,
		named.tedix === "added" && (
			<RemoveTedixButton api={api} key="remove" tool={named} />
		),
		!runner || (!state.setup.signedIn && !on) ? (
			<Button
				disabled={
					Boolean(view.working || enrollment?.error) || named.found !== "found"
				}
				key="enable"
				onClick={() => void api.setup("run-tasks", named.id).catch(() => {})}
				size="sm"
				variant="outline"
			>
				Use {named.name}
			</Button>
		) : (
			<span className="inline-flex items-center gap-2" key="tasks">
				<span className="type-tedix-body text-kumo-subtle">
					Allow on this {computer}
				</span>
				<PanelToggle
					checked={on}
					disabled={Boolean(view.working)}
					label={`Let ${named.name} do assigned work on this ${computer}`}
					onChange={(next) => {
						const command = tasksToggleCommand(state, named, next);
						if (command) void runPanelCommand(api, command).catch(() => {});
					}}
				/>
			</span>
		),
	].filter(Boolean);
	return {
		key: named.id,
		icon: TOOL_ICON[named.id],
		image: app ? state.setup.appIcons?.[app] : undefined,
		title: named.name,
		lines,
		tone:
			identity.mismatch || (!view.working && (limit || usage?.near))
				? "warn"
				: view.tone === "warn"
					? "warn"
					: undefined,
		controls,
		below: (
			<FailNote
				api={api}
				details={view.details}
				error={view.error}
				retry={view.retry}
			/>
		),
	};
}
