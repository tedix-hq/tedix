import {
	CheckIcon,
	CodeIcon,
	CopyIcon,
	DownloadSimpleIcon,
} from "@phosphor-icons/react";
import type { CatalogSurfaceConfig } from "@tedix/api-contract/schemas/os-catalog-surface";
import { exportCatalogSurfaceToTsx } from "@tedix/api-contract/utils/catalog-surface-export";
import { useEffect, useMemo, useState } from "react";
import { Button } from "@/components/kumo/button";
import { CodeBlock } from "@/components/kumo/code";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "@/components/kumo/dialog";
import { toast } from "@/components/kumo/toast";

/** Shows the surface as a runtime-app `client.tsx` to copy or download. */
export function CatalogTsxExport({ config }: { config: CatalogSurfaceConfig }) {
	const [open, setOpen] = useState(false);
	const [copied, setCopied] = useState(false);
	const source = useMemo(
		() => (open ? exportCatalogSurfaceToTsx(config) : ""),
		[open, config],
	);
	useEffect(() => {
		if (!copied) return;
		const timer = setTimeout(() => setCopied(false), 2_000);
		return () => clearTimeout(timer);
	}, [copied]);
	const copy = async () => {
		try {
			await navigator.clipboard.writeText(source);
			setCopied(true);
		} catch {
			toast.error("Could not copy. Select the code and copy it instead.");
		}
	};
	const download = () => {
		const url = URL.createObjectURL(
			new Blob([source], { type: "text/plain;charset=utf-8" }),
		);
		const link = document.createElement("a");
		link.href = url;
		link.download = "client.tsx";
		document.body.append(link);
		link.click();
		link.remove();
		setTimeout(() => URL.revokeObjectURL(url), 1_000);
	};
	return (
		<Dialog open={open} onOpenChange={setOpen}>
			<DialogTrigger render={<Button variant="ghost" size="sm" />}>
				<CodeIcon aria-hidden size={16} />
				<span className="sr-only sm:not-sr-only">Export TSX</span>
			</DialogTrigger>
			<DialogContent size="xl">
				<DialogHeader>
					<DialogTitle>Export as client.tsx</DialogTitle>
					<DialogDescription>
						This dashboard as an editable runtime app. Paste it into an app's
						client.tsx to change how it looks or works. The app needs
						outputs.read on the same sheets.
					</DialogDescription>
				</DialogHeader>
				<CodeBlock
					lang="tsx"
					code={source}
					className="max-h-[60vh] min-w-0 overflow-auto"
				/>
				<DialogFooter>
					<Button variant="outline" onClick={download}>
						<DownloadSimpleIcon aria-hidden size={16} />
						Download
					</Button>
					<Button onClick={() => void copy()}>
						{copied ? (
							<CheckIcon aria-hidden size={16} />
						) : (
							<CopyIcon aria-hidden size={16} />
						)}
						<span role="status">{copied ? "Copied" : "Copy code"}</span>
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
