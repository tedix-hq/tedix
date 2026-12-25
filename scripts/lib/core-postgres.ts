/** Core Postgres access for operator scripts that a person runs by hand. */
import { SQL } from "bun";

export type CoreQuery = <Row extends Record<string, unknown>>(
	text: string,
	params?: readonly (string | number | null)[],
) => Promise<Row[]>;

/**
 * Open the core database named by `CORE_DATABASE_URL` for the length of `use`.
 * The URL comes from the environment only, so credentials never reach shell
 * history. Without `write`, every statement runs in a read-only transaction.
 */
export async function withCorePostgres<T>(
	options: { write: boolean },
	use: (query: CoreQuery, target: string) => Promise<T>,
): Promise<T> {
	const value = process.env["CORE_DATABASE_URL"];
	if (!value)
		throw new Error(
			"Set CORE_DATABASE_URL to the installation's core Postgres connection string",
		);
	const url = new URL(value);
	const client = new SQL(value, { adapter: "postgres", max: 1 });
	try {
		return await use(
			async <Row extends Record<string, unknown>>(
				text: string,
				params: readonly (string | number | null)[] = [],
			) => {
				const rows = options.write
					? await client.unsafe<Row[]>(text, [...params])
					: await client.begin("read only", (tx) =>
							tx.unsafe<Row[]>(text, [...params]),
						);
				return [...rows];
			},
			`${url.hostname}${url.pathname}`,
		);
	} finally {
		await client.close();
	}
}
