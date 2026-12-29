import {
	createContext,
	lazy,
	Suspense,
	useCallback,
	useContext,
	useEffect,
	useRef,
	useState,
} from "react";
import type { ReactNode } from "react";
import { rowInUseDependents, type RowInUseDependent } from "@/lib/orpc-error";

const OutputRemovalDialog = lazy(async () => ({
	default: (await import("./output-dialogs")).OutputRemovalDialog,
}));

type ConfirmArchive = (
	title: string,
	uses: RowInUseDependent[],
) => Promise<boolean>;
type Confirmation = {
	title: string;
	uses: RowInUseDependent[];
	resolve: (confirmed: boolean) => void;
};

const ArchiveConfirmationContext = createContext<ConfirmArchive | null>(null);

// Hosted above the menus so closing a menu doesn't discard the confirmation.
export function OutputArchiveConfirmationProvider({
	children,
}: {
	children: ReactNode;
}) {
	const pending = useRef<Confirmation[]>([]);
	const mounted = useRef(true);
	const [current, setCurrent] = useState<Confirmation | null>(null);
	const [open, setOpen] = useState(false);
	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
			for (const request of pending.current.splice(0)) request.resolve(false);
		};
	}, []);
	const confirm = useCallback<ConfirmArchive>(
		(title, uses) =>
			new Promise((resolve) => {
				if (!mounted.current) {
					resolve(false);
					return;
				}
				const request = { title, uses, resolve };
				if (pending.current.push(request) === 1) {
					setCurrent(request);
					setOpen(true);
				}
			}),
		[],
	);
	const respond = (confirmed: boolean) => {
		if (!current || pending.current[0] !== current) return;
		pending.current.shift();
		const next = pending.current[0];
		if (next) setCurrent(next);
		else setOpen(false);
		current.resolve(confirmed);
	};
	return (
		<ArchiveConfirmationContext.Provider value={confirm}>
			{children}
			{current ? (
				<Suspense fallback={null}>
					<OutputRemovalDialog
						action="archive"
						open={open}
						title={current.title}
						dependents={current.uses}
						onClose={() => respond(false)}
						onConfirm={() => respond(true)}
					/>
				</Suspense>
			) : null}
		</ArchiveConfirmationContext.Provider>
	);
}

export function useArchiveWithConfirmation() {
	const confirm = useContext(ArchiveConfirmationContext);
	return async function archiveWithConfirmation<T>(
		title: string,
		archive: (acknowledgeDependents?: string[]) => Promise<T>,
		refusedUses?: RowInUseDependent[],
	): Promise<T | null> {
		const acknowledged = new Map<string, RowInUseDependent>();
		let uses = refusedUses ?? [];
		for (;;) {
			if (uses.length) {
				for (const use of uses) acknowledged.set(use.key, use);
				if (!(await confirm?.(title, [...acknowledged.values()]))) return null;
			}
			try {
				return await archive(
					acknowledged.size ? [...acknowledged.keys()] : undefined,
				);
			} catch (error) {
				uses = rowInUseDependents(error);
				if (!uses.some((use) => !acknowledged.has(use.key))) throw error;
			}
		}
	};
}
