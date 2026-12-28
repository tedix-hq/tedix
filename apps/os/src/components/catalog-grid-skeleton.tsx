import { Skeleton } from "@/components/kumo/skeleton";

export const catalogGridClass =
	"grid min-w-0 gap-4 sm:grid-cols-2 lg:grid-cols-3";

export function CatalogGridSkeleton() {
	return (
		<div className={catalogGridClass} aria-hidden>
			{Array.from({ length: 6 }, (_, index) => (
				<Skeleton key={index} className="h-40 rounded-xl" />
			))}
		</div>
	);
}
