import type { SheetChange } from "@tedix/api-contract/utils/sheet-changes";
import { useState } from "react";
import { Button } from "@/components/kumo/button";
import { sheetChangeWords } from "@/lib/sheet-change-words";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { useOsLocale } from "@/lib/use-os-locale";
import { cn } from "@/lib/utils";
import { germanCopy } from "@/shared/os-copy-de";

/** Changes drawn at once; the button below them draws the next ones. */
const PAGE = 200;

/** What saving a sheet changes, one line each. */
export function SheetChangeList({
	changes,
	className,
}: {
	changes: readonly SheetChange[];
	className?: string;
}) {
	useOsLocale();
	const [shown, setShown] = useState(PAGE);
	const rest = changes.length - shown;
	return (
		<div
			className={cn(
				"workspace-chat-approval-preview type-tedix-control",
				className,
			)}
		>
			<ul className="m-0 grid list-none gap-1 p-0">
				{changes.slice(0, shown).map((change, index) => (
					<li key={index} className="break-words">
						{sanitizeUntrustedText(sheetChangeWords(change))}
					</li>
				))}
			</ul>
			{rest > 0 ? (
				<Button
					size="sm"
					variant="ghost"
					onClick={() => setShown(shown + PAGE)}
				>
					{germanCopy(
						`Show more (${rest} left)`,
						`Mehr anzeigen (noch ${rest})`,
					)}
				</Button>
			) : null}
		</div>
	);
}
