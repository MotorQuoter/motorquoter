import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import globals from "globals";

const eslintConfig = defineConfig([
  ...nextVitals,
  // batch 264: a name read where it was never declared (batch 260's `tokenCheck`
  // in route.js) is an error. app/ and lib/ hold both client components and
  // server code, so they get browser + node globals; config/ and scripts/ are
  // node only. scripts/validate-no-undef.mjs runs this rule in prebuild.
  {
    files: ["app/**/*.{js,jsx,mjs,cjs}", "lib/**/*.{js,jsx,mjs,cjs}"],
    languageOptions: { globals: { ...globals.browser, ...globals.node } },
    rules: { "no-undef": "error" },
  },
  {
    files: ["config/**/*.{js,mjs,cjs}", "scripts/**/*.{js,mjs,cjs}"],
    languageOptions: { globals: { ...globals.node } },
    rules: { "no-undef": "error" },
  },
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
  ]),
]);

export default eslintConfig;
