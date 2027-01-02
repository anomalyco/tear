/** Child process: a user plugin registered before/after tear's still transforms its files. */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const mode = process.argv[2] ?? "after";
const root = mkdtempSync(join(tmpdir(), "tear-plugin-order-"));
const plain = join(root, "plain.tsx");
const lazy = join(root, "lazy.tsx");
const dep = join(root, "dep.ts");
writeFileSync(plain, "export default 'orig';");
writeFileSync(dep, "export default 'dep';");
writeFileSync(lazy, "export const load = () => import('./dep.ts');\nexport default 'orig';");

const registerUser = () =>
  Bun.plugin({
    name: "user-jsx",
    setup(build) {
      build.onLoad({ filter: /\.tsx$/ }, () =>
        mode === "undef"
          ? undefined
          : {
              loader: "js",
              contents: "export const load = () => import('./dep.ts');\nexport default 'USER';",
            },
      );
    },
  });

const { trackImportIo } = await import("../../../src/js/import-io.ts");
if (mode === "before") {
  registerUser();
  trackImportIo();
} else {
  trackImportIo();
  registerUser();
}

const a = await import(plain);
const b = await import(lazy);
console.log(JSON.stringify({ plain: a.default, lazy: b.default, load: typeof b.load }));
