import { Check, Copy } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { SettingsSection } from "@/components/kumo/page";
import { SettingsRow, SettingsRows } from "@/components/kumo/settings-row";
import { Switch } from "@/components/kumo/switch";
import type { PanelActionDesc, PanelCommand } from "@/lib/desktop-panel";
import type { DesktopShellApi } from "@/lib/desktop-shell";
import {
	reportSettingFailure,
	runPanelCommand,
} from "./desktop-settings-panel-actions";

export { reportSettingFailure, runPanelCommand };
export { usePanelState } from "./desktop-settings-panel-actions";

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

/** A row's buttons. A lone button goes in bare, so `SettingsRow` can place it. */
export function PanelControls({
	controls,
	api,
}: {
	controls: PanelActionDesc[];
	api: DesktopShellApi;
}) {
	const buttons = controls.map((desc, index) => (
		<PanelButton
			api={api}
			desc={desc}
			key={desc.key ?? `${desc.label}:${index}`}
		/>
	));
	return buttons.length === 1 ? (
		buttons
	) : (
		<span className="flex flex-wrap items-center gap-1.5 sm:justify-end">
			{buttons}
		</span>
	);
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
			{controls?.length ? (
				<PanelControls api={api} controls={controls} />
			) : null}
		</SettingsRow>
	);
}

export function PanelGroup({
	id,
	title,
	description,
	children,
}: {
	id?: string;
	title?: string;
	description?: string;
	children: React.ReactNode;
}) {
	return (
		<SettingsSection
			id={id}
			className="scroll-mt-28"
			heading={title}
			description={description}
		>
			<SettingsRows>{children}</SettingsRows>
		</SettingsSection>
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
				<div className="grid gap-tedix-section pt-4">{children}</div>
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
					Try again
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
