export function NoLayoutFallback() {
	return (
		<div
			data-render-complete="true"
			data-widget-container="true"
			className="widget-container p-4 text-center text-muted-foreground"
		>
			<p>No layout configured</p>
		</div>
	);
}

export function LoadingLayoutFallback() {
	return (
		<div
			data-widget-container="true"
			className="widget-container mx-auto max-w-4xl space-y-4 p-4"
		>
			<div className="h-8 w-1/3 animate-pulse rounded-lg bg-muted" />
			<div className="grid grid-cols-3 gap-4">
				<div className="h-48 animate-pulse rounded-lg bg-muted" />
				<div className="h-48 animate-pulse rounded-lg bg-muted" />
				<div className="h-48 animate-pulse rounded-lg bg-muted" />
			</div>
		</div>
	);
}
