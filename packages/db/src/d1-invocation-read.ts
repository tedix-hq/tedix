import { getD1BindingKey } from "./d1-binding-key";
import { getD1InvocationReads } from "./d1-ledger";

/** Share a read only until the enclosing request, scheduled run or queue batch ends. */
export function memoizeD1InvocationRead<T>(
	name: string,
	client: object,
	read: () => Promise<T>,
): Promise<T> {
	const reads = getD1InvocationReads();
	if (!reads) return read();
	let bindings = reads.get(name);
	if (!bindings) {
		bindings = new Map();
		reads.set(name, bindings);
	}
	const key = getD1BindingKey(client);
	const existing = bindings.get(key);
	if (existing) return existing as Promise<T>;
	const result = read();
	bindings.set(key, result);
	return result;
}

export function invalidateD1InvocationRead(name: string, client: object): void {
	getD1InvocationReads()?.get(name)?.delete(getD1BindingKey(client));
}
