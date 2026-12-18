import { Link } from "@tanstack/react-router";

export function ChatOutputLinks({
	ids,
	labels,
}: {
	ids: readonly string[];
	labels?: ReadonlyMap<string, string>;
}) {
	return (
		<ul className="m-0 grid list-none gap-1 p-0 type-tedix-control">
			{ids.map((id, index) => (
				<li key={id}>
					<Link
						className="text-kumo-brand hover:underline"
						to="/outputs/$outputId"
						params={{ outputId: id }}
					>
						{labels?.get(id) ?? `Output ${index + 1}`}
					</Link>
				</li>
			))}
		</ul>
	);
}
