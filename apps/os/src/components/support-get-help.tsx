import { germanCopy } from "@/shared/os-copy-de";
import { optionalLazy } from "@/lib/optional-lazy";
import { Question } from "@phosphor-icons/react";
import { useContext, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { DropdownMenuItem } from "@/components/kumo/dropdown-menu";
import { OsTopbarMenuContext } from "@/components/os-topbar-actions-context";
import type { SupportReport } from "@tedix/api-contract/schemas/support";
import { Button } from "@/components/kumo/button";

/** What the Mac app passes when its "Get help" opens this form. */
export type HelpPrefill = Partial<
	Pick<SupportReport, "title" | "expected" | "actual" | "page">
>;

const loadDialog = () => import("@/components/support-get-help-dialog");
const SupportGetHelpDialog = optionalLazy(
	async () => (await loadDialog()).SupportGetHelpDialog,
);
/** Fetches the form while the pointer is on its way to the click. */
const preloadDialog = () => void loadDialog().catch(() => {});

export function SupportGetHelp({ organization }: { organization: string }) {
	const menu = useContext(OsTopbarMenuContext);
	const [open, setOpen] = useState(false);
	const [request, setRequest] = useState<{
		key: number;
		prefill: HelpPrefill;
	} | null>(null);
	// The Mac app's "Get help" opens this form filled in with what it found
	// on the Mac; the person still reviews and approves before anything is sent.
	useEffect(() => {
		const open = (event: Event) => {
			const detail = (event as CustomEvent<HelpPrefill & { handled?: boolean }>)
				.detail;
			if (!detail) return;
			detail.handled = true;
			start(detail);
		};
		window.addEventListener("tedix:get-help", open);
		return () => window.removeEventListener("tedix:get-help", open);
	});
	function start(prefill: HelpPrefill = {}) {
		setRequest((last) => ({ key: (last?.key ?? 0) + 1, prefill }));
		setOpen(true);
	}
	return (
		<>
			{menu ? (
				menu.target &&
				createPortal(
					<DropdownMenuItem
						onClick={() => start()}
						onFocus={preloadDialog}
						onPointerEnter={preloadDialog}
					>
						<Question aria-hidden size={18} />
						{germanCopy("Get help", "Hilfe")}
					</DropdownMenuItem>,
					menu.target,
				)
			) : (
				<Button
					variant="ghost"
					size="sm"
					onClick={() => start()}
					onFocus={preloadDialog}
					onPointerEnter={preloadDialog}
					aria-label={germanCopy("Get help", "Hilfe")}
					title={germanCopy("Get help", "Hilfe")}
					className="max-sm:size-11 max-sm:p-0"
				>
					<Question aria-hidden size={20} className="sm:hidden" />
					<span className="max-sm:sr-only">
						{germanCopy("Get help", "Hilfe")}
					</span>
				</Button>
			)}
			{request ? (
				<SupportGetHelpDialog
					key={request.key}
					organization={organization}
					prefill={request.prefill}
					open={open}
					onOpenChange={setOpen}
					finalFocus={menu?.anchor}
				/>
			) : null}
		</>
	);
}
