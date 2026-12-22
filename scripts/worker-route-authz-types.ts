export type RouteClass = "guarded" | "public" | "unguarded";

export type RouteFinding = {
	/** `<repo-relative file>::<label>` — the finding key. */
	key: string;
	app: string;
	file: string;
	line: number;
	label: string;
	classification: RouteClass;
	/** The `// authz: public` reason, when classification is "public". */
	publicReason?: string;
};
