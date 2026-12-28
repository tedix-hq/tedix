import { Skeleton } from "@/components/kumo/skeleton";

/**
 * The one loading recipe for list surfaces: grey blocks in the geometry of the
 * rows they replace. `rowClassName` sets the row height (defaults to the
 * standard 56px list row). Rows stay on `Skeleton`, the OS adapter over Kumo's
 * `SkeletonLine`, so the list draws the same shimmer as every other loading
 * state.
 */
export function ListSkeleton({
	label,
	rows = 3,
	rowClassName = "h-14",
}: {
	label?: string;
	rows?: number;
	rowClassName?: string;
}) {
	return (
		<div
			className="grid gap-2"
			role={label ? "status" : undefined}
			aria-label={label}
			aria-busy={label ? true : undefined}
			aria-hidden={label ? undefined : true}
		>
			{Array.from({ length: rows }, (_, index) => (
				<Skeleton key={index} className={rowClassName} />
			))}
		</div>
	);
}
