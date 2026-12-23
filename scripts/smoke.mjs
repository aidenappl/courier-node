// Loads the built package both ways, as a consumer would: import and require.
import { createRequire } from "node:module";
import assert from "node:assert/strict";

const esm = await import("@aidenappleby/courier");
const cjs = createRequire(import.meta.url)("@aidenappleby/courier");
for (const [name, mod] of [["esm", esm], ["cjs", cjs]]) {
  assert.equal(typeof mod.Courier, "function", `${name}: Courier`);
  assert.equal(typeof mod.verifyWebhook, "function", `${name}: verifyWebhook`);
  assert.equal(typeof mod.isSuppressed, "function", `${name}: isSuppressed`);
  assert.equal(String(new mod.Courier({ key: "crr_live_x" })), "Courier{https://courier.appleby.cloud, key crr_live_[redacted]}");
}
console.log("esm and cjs builds load");
