const bindingKeys = new WeakMap<object, object>();

/** Cache identity survives observation wrappers. */
export function getD1BindingKey(client: object): object {
	return bindingKeys.get(client) ?? client;
}

export function registerD1BindingKey(client: object, binding: object): void {
	bindingKeys.set(client, getD1BindingKey(binding));
}
