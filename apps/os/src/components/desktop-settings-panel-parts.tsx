import { Check, Copy } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { myWorkspacesDirectoryQueryOptions } from "@/lib/query-options/admin";
import { SettingsRow, SettingsRows } from "@/components/kumo/settings-row";
import { Switch } from "@/components/kumo/switch";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import {
	type DesktopShellApi,
	type PanelState,
	desktopShell,
} from "@/lib/desktop-shell";
import type { PanelActionDesc, PanelCommand } from "@/lib/desktop-panel";
import { errorMessage } from "@/lib/orpc-error";

/* ------------------------------------------------------------------ */
/* The bridge and one command runner.                                   */

// Installed Desktop bridges do not offer IPC unsubscription. Keep one
// listener per bridge while Settings pages subscribe and unsubscribe locally.
const panelListeners = new WeakMap<
	DesktopShellApi,
	Set<(state: PanelState) => void>
>();

export function usePanelState(): {
	api: DesktopShellApi | undefined;
	state: PanelState | undefined;
	error: unknown;
	retrying: boolean;
	retry: () => void;
} {
	const api = desktopShell();
	const [state, setState] = useState<PanelState | undefined>(undefined);
	const [read, setRead] = useState<{ attempt: number; error?: unknown }>({
		attempt: 0,
	});
	const [reading, setReading] = useState(false);
	useEffect(() => {
		if (!api) return;
		let listeners = panelListeners.get(api);
		if (!listeners) {
			const subscribers = new Set<(state: PanelState) => void>();
			api.onState((incoming) => {
				for (const notify of subscribers) notify(incoming);
			});
			panelListeners.set(api, subscribers);
			listeners = subscribers;
		}
		listeners.add(setState);
		return () => {
			listeners.delete(setState);
		};
	}, [api]);
	const attempt = read.attempt;
	useEffect(() => {
		if (!api) return;
		let live = true;
		setReading(true);
		api.state().then(
			(incoming) => {
				if (!live) return;
				setState(incoming);
				setRead((current) => ({ attempt: current.attempt }));
				setReading(false);
			},
			(error: unknown) => {
				if (!live) return;
				setRead((current) => ({ attempt: current.attempt, error }));
				setReading(false);
			},
		);
		return () => {
			live = false;
		};
	}, [api, attempt]);
	const retry = useCallback(
		() => setRead((current) => ({ ...current, attempt: current.attempt + 1 })),
		[],
	);
	// The desktop app knows each organization only by its sign-in id. Show
	// the name the person knows it by, from their own organization list.
	const directory = useQuery({
		...myWorkspacesDirectoryQueryOptions({ limit: 100, offset: 0 }),
		enabled: Boolean(api),
	}).data?.data;
	const named = useMemo(
		() => (state ? withOrganizationNames(state, directory ?? []) : state),
		[state, directory],
	);
	return {
		api,
		state: named,
		error: read.error,
		retrying: reading,
		retry,
	};
}

/** Replaces sign-in ids with organization names wherever the state lists them. */
export function withOrganizationNames(
	state: PanelState,
	directory: readonly {
		org: {
			organizationId: string;
			slug: string;
			name: string;
			descopeTenantId: string | null;
		};
	}[],
): PanelState {
	const profiles = state.setup.organizationProfiles;
	if (!profiles) return state;
	const nameOf = ({ id, name }: { id: string; name: string }) => {
		const bare = id.replace(/^org_/, "");
		const match = directory.find(
			({ org }) =>
				org.descopeTenantId === id ||
				org.organizationId === id ||
				org.slug === bare,
		);
		if (match) return match.org.name;
		// A profile the CLI named itself already carries a readable name.
		if (name !== id && name !== bare) return name;
		return id.startsWith("personal_") ? "Personal" : bare;
	};
	return {
		...state,
		setup: {
			...state.setup,
			organizationProfiles: profiles.map((profile) => ({
				...profile,
				name: nameOf(profile),
			})),
		},
	};
}

export function reportSettingFailure(
	write: Promise<void> | undefined,
	title: string,
) {
	void write?.catch((error: unknown) => {
		toast.error(title, {
			description: errorMessage(
				error,
				"The desktop app did not accept the change. Try again.",
			),
		});
	});
}

export async function runPanelCommand(
	api: DesktopShellApi,
	command: PanelCommand,
): Promise<void> {
	switch (command.type) {
		case "setup":
			return api.setup(command.action, command.id);
		case "panel":
			return api.action(command.name);
		case "set":
			return api.set(command.index, command.key, command.value);
		case "open":
			return api.open(command.link);
		case "openOs":
			return api.openOs(command.path);
		case "pickAccount":
			return api.pickAccount(command.host);
		case "copy":
			return api.copy(command.text);
		case "openWork":
			return api.openWork(command.itemId);
	}
}

/* ------------------------------------------------------------------ */
/* Small controls.                                                      */

const KIND_VARIANT = {
	primary: "default",
	plain: "outline",
	quiet: "ghost",
	link: "link",
} as const;

export function PanelButton({
	desc,
	api,
	size = "sm",
}: {
	desc: PanelActionDesc;
	api: DesktopShellApi;
	size?: "sm" | "xs";
}) {
	const [busy, setBusy] = useState<string | undefined>(undefined);
	const [finished, setFinished] = useState<string | undefined>(undefined);
	const run = async () => {
		if (!desc.command) return;
		setBusy(desc.pending ?? "…");
		try {
			await runPanelCommand(api, desc.command);
			if (desc.done) {
				setFinished(desc.done);
				setTimeout(() => setFinished(undefined), 1500);
			}
		} catch {
			/* The next state push shows what happened. */
		} finally {
			setBusy(undefined);
		}
	};
	return (
		<Button
			aria-busy={busy !== undefined || undefined}
			disabled={desc.disabled || busy !== undefined}
			loading={busy !== undefined}
			onClick={() => void run()}
			size={size}
			variant={KIND_VARIANT[desc.kind]}
		>
			{busy ?? finished ?? desc.label}
		</Button>
	);
}

export function PanelToggle({
	label,
	checked,
	onChange,
	disabled,
}: {
	label: string;
	checked: boolean;
	onChange: (on: boolean) => void;
	disabled?: boolean;
}) {
	return (
		<Switch
			aria-label={label}
			checked={checked}
			disabled={disabled}
			onCheckedChange={(on) => onChange(on === true)}
		/>
	);
}

export function toneClass(tone: "good" | "warn" | "bad" | undefined) {
	return tone === "warn"
		? "text-kumo-warning"
		: tone === "bad"
			? "text-kumo-danger"
			: tone === "good"
				? "text-kumo-success"
				: "text-kumo-subtle";
}

/** One settings line: title and one muted line on the left, control right. */
export function PanelItem({
	icon: Icon,
	image,
	title,
	sub,
	tone,
	plain,
	controls,
	below,
	api,
}: {
	icon?: React.ComponentType<{ size?: number }>;
	image?: string;
	title: React.ReactNode;
	sub?: React.ReactNode;
	tone?: "good" | "warn" | "bad";
	plain?: boolean;
	controls?: PanelActionDesc[];
	below?: React.ReactNode;
	api: DesktopShellApi;
}) {
	return (
		<SettingsRow
			className="items-start sm:items-start"
			description={
				<div className={toneClass(tone)}>
					{typeof sub === "string" ? (
						<span className="whitespace-pre-line">{sub}</span>
					) : (
						sub
					)}
					{below}
				</div>
			}
			icon={
				image ? (
					<img
						alt=""
						className="size-5 rounded-md object-contain"
						src={image}
					/>
				) : Icon ? (
					<Icon size={18} />
				) : undefined
			}
			title={<span className={plain ? "font-normal" : undefined}>{title}</span>}
		>
			<span className="flex flex-wrap items-center justify-end gap-1.5">
				{controls?.map((desc, index) => (
					<PanelButton
						api={api}
						desc={desc}
						key={desc.key ?? `${desc.label}:${index}`}
					/>
				))}
			</span>
		</SettingsRow>
	);
}

export function PanelGroup({
	title,
	description,
	children,
}: {
	title?: string;
	description?: string;
	children: React.ReactNode;
}) {
	return (
		<div className="grid gap-3">
			{title ? (
				<div className="grid gap-0.5">
					<Text as="h3" role="section" weight="medium">
						{title}
					</Text>
					{description ? <Text tone="secondary">{description}</Text> : null}
				</div>
			) : null}
			<SettingsRows>{children}</SettingsRows>
		</div>
	);
}

export function SettingsDisclosure({
	label,
	children,
}: {
	label: string;
	children: React.ReactNode;
}) {
	return (
		<Collapsible>
			<CollapsibleDefaultTrigger className="w-full">
				{label}
			</CollapsibleDefaultTrigger>
			<CollapsibleContent>
				<div className="grid gap-5 pt-3">{children}</div>
			</CollapsibleContent>
		</Collapsible>
	);
}

/** A failed step's message, its retry, and the printed details to copy. */
export function FailNote({
	error,
	retry,
	details,
	api,
}: {
	error?: string;
	retry?: PanelCommand;
	details?: string;
	api: DesktopShellApi;
}) {
	if (!error) return null;
	return (
		<div className="mt-2 flex flex-wrap items-center gap-2 type-tedix-body text-kumo-danger">
			<span>{error}</span>
			{retry ? (
				<Button
					onClick={() => void runPanelCommand(api, retry).catch(() => {})}
					size="xs"
					variant="link"
				>
					Retry
				</Button>
			) : null}
			{details ? (
				<Button
					onClick={() =>
						reportSettingFailure(
							Promise.resolve().then(() => api.copy(details)),
							"Could not copy the details",
						)
					}
					size="xs"
					variant="link"
				>
					<Copy size={13} /> Details
				</Button>
			) : null}
		</div>
	);
}

export function ReadyMark({ label = "Ready" }: { label?: string }) {
	return (
		<Badge variant="success">
			<Check size={12} weight="bold" /> {label}
		</Badge>
	);
}

export function CopyButton({
	text,
	label = "Copy",
	api,
}: {
	text: string;
	label?: string;
	api: DesktopShellApi;
}) {
	const [result, setResult] = useState<"copied" | "failed">();
	const reset = useRef<ReturnType<typeof setTimeout>>(undefined);
	const mounted = useRef(true);
	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
			clearTimeout(reset.current);
		};
	}, []);
	const show = (next: "copied" | "failed") => {
		if (!mounted.current) return;
		clearTimeout(reset.current);
		setResult(next);
		reset.current = setTimeout(() => setResult(undefined), 1500);
	};
	return (
		<Button
			onClick={() => {
				Promise.resolve()
					.then(() => api.copy(text))
					.then(
						() => show("copied"),
						() => show("failed"),
					);
			}}
			size="xs"
			variant="outline"
		>
			{result === "copied"
				? "Copied"
				: result === "failed"
					? "Copy failed"
					: label}
		</Button>
	);
}
