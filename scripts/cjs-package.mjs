// Marks dist/cjs as CommonJS: the package is "type": "module", so without
// this Node would read the .js files there as ESM.
import { writeFileSync } from "node:fs";

writeFileSync(new URL("../dist/cjs/package.json", import.meta.url), JSON.stringify({ type: "commonjs" }) + "\n");
