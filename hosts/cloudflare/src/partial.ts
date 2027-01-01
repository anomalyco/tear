/**
 * A binding tear only has the `supported` part of. Any other name reads as a function, as on workerd's
 * service bindings; calling or awaiting one calls `refuse` with what the app used, such as
 * `env.API.users.get()`.
 */
export function partialBinding(name: string, supported: object, refuse: (use: string) => never): object {
  const member = (path: string): unknown =>
    new Proxy(() => {}, {
      apply: () => refuse(`${path}()`),
      get: (target, key) => {
        // What JavaScript itself reads to print or compare it.
        if (typeof key === "symbol" || key in Object.prototype || key === "toJSON") return Reflect.get(target, key);
        return key === "then" ? () => refuse(path) : member(`${path}.${key}`);
      },
    });
  return new Proxy(supported, {
    get: (target, key) => {
      // The binding itself can be awaited and printed.
      if (typeof key === "symbol" || key in target || key === "then" || key === "toJSON") return Reflect.get(target, key);
      return member(`env.${name}.${key}`);
    },
  });
}
