import type { Spec } from "@json-render/core";
import { JSONUIProvider, Renderer } from "@json-render/react";
import type { ComponentProps } from "react";
import { tedixRegistry } from "./registry";
import { tedixDirectives } from "./tedix-directives";

type TedixNodeRendererProps = Pick<
	ComponentProps<typeof JSONUIProvider>,
	"store" | "handlers"
> & { spec: Spec };

export function TedixNodeRenderer({
	spec,
	store,
	handlers,
}: TedixNodeRendererProps) {
	return (
		<JSONUIProvider
			registry={tedixRegistry}
			store={store}
			handlers={handlers}
			directives={tedixDirectives}
		>
			<Renderer spec={spec} registry={tedixRegistry} />
		</JSONUIProvider>
	);
}
