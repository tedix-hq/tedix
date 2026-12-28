import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Kbd } from "@/components/kumo/kbd";

export function ShortcutsDialog({
	open,
	onOpenChange,
	title,
	description,
	shortcuts,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	title: string;
	description: string;
	shortcuts: readonly { keys: readonly string[]; does: string }[];
}) {
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent showCloseButton>
				<DialogHeader>
					<DialogTitle>{title}</DialogTitle>
					<DialogDescription>{description}</DialogDescription>
				</DialogHeader>
				<ul className="m-0 grid list-none gap-2 p-0">
					{shortcuts.map(({ does, keys }) => (
						<li key={does} className="flex items-center justify-between gap-4">
							<span>{does}</span>
							<span className="flex shrink-0 gap-1">
								{keys.map((key) => (
									<Kbd key={key}>{key}</Kbd>
								))}
							</span>
						</li>
					))}
				</ul>
			</DialogContent>
		</Dialog>
	);
}
