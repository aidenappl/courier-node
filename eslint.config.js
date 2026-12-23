// @ts-check
import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["dist/", "node_modules/", "coverage/"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["scripts/**/*.mjs"],
    languageOptions: { globals: { console: "readonly", URL: "readonly", process: "readonly" } },
  },
  {
    files: ["src/**/*.ts"],
    rules: {
      // Zero runtime dependencies: only node: built-ins.
      "no-restricted-imports": ["error", { patterns: [{ regex: "^(?!node:|\\.)", message: "@aidenappleby/courier has no runtime dependencies" }] }],
      complexity: ["error", 15],
    },
  },
);
