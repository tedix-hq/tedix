import { Info } from "@phosphor-icons/react";
import {
	createContext,
	lazy,
	Suspense,
	useContext,
	useRef,
	useState,
	type ReactNode,
} from "react";
import { Button } from "@/components/kumo/button";
import {
	Sheet,
	SheetBody,
	SheetContent,
	SheetHeader,
	SheetTitle,
} from "@/components/kumo/sheet";
import { HomeRunIdentity } from "@/components/home-run-identity";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/kumo/tooltip";
import { LoadingArea } from "@/components/loading-area";

const ExecutionDetails = lazy(async () => {
	const module = await import("@/components/home-execution-detail-page");
	return { default: module.HomeExecutionDetailPage };
});
const DetailsContext = createContext<
	((runId: string, trigger: HTMLElement) => void) | null
>(null);

function ChatExecutionSheet({
	runId,
	branchId,
	onClose,
	trigger,
}: {
	runId?: string;
	branchId?: string;
	onClose: () => void;
	trigger?: HTMLElement | null;
}) {
	return (
		<Sheet
			open={Boolean(runId)}
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
		>
			<SheetContent size="lg" finalFocus={trigger ? () => trigger : undefined}>
				<SheetHeader>
					<SheetTitle>Response details</SheetTitle>
				</SheetHeader>
				<SheetBody>
					{runId ? (
						<>
							<div className="px-4 pb-2 sm:px-6">
								<HomeRunIdentity runId={runId} />
							</div>
							<Suspense fallback={<LoadingArea className="h-32" />}>
								<ExecutionDetails runId={runId} branchId={branchId} embedded />
							</Suspense>
						</>
					) : null}
				</SheetBody>
			</SheetContent>
		</Sheet>
	);
}

export function ChatExecutionDetailsProvider({
	runId,
	branchId,
	onOpen,
	onClose,
	children,
}: {
	runId?: string;
	branchId?: string;
	onOpen: (runId: string) => void;
	onClose: () => void;
	children: ReactNode;
}) {
	const trigger = useRef<HTMLElement | null>(null);
	return (
		<DetailsContext.Provider
			value={(id, element) => {
				trigger.current = element;
				onOpen(id);
			}}
		>
			{children}
			<ChatExecutionSheet
				runId={runId}
				branchId={branchId}
				onClose={onClose}
				trigger={trigger.current}
			/>
		</DetailsContext.Provider>
	);
}

export function ChatExecutionDetailsButton({ runId }: { runId: string }) {
	const openDetails = useContext(DetailsContext);
	const [open, setOpen] = useState(false);
	const trigger = useRef<HTMLButtonElement | null>(null);
	return (
		<>
			<Tooltip>
				<TooltipTrigger
					render={
						<Button
							ref={trigger}
							type="button"
							aria-label="Details"
							aria-haspopup="dialog"
							variant="ghost"
							size="icon-sm"
							icon={<Info size={16} />}
							onClick={(event) => {
								if (openDetails) openDetails(runId, event.currentTarget);
								else setOpen(true);
							}}
						/>
					}
				/>
				<TooltipContent>Details</TooltipContent>
			</Tooltip>
			{!openDetails ? (
				<ChatExecutionSheet
					runId={open ? runId : undefined}
					onClose={() => setOpen(false)}
					trigger={trigger.current}
				/>
			) : null}
		</>
	);
}
