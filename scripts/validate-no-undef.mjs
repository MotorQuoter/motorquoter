// batch 264: a name read where it was never declared must fail the build.
// batch 260 item 5 read `tokenCheck` outside the block that declared it
// (route.js:3517 at 99a6072); every promo run threw a ReferenceError, and the
// eslint step that ran on the changed files said "clean" because `no-undef`
// was never switched on.
//
// Runs ESLint's API with ONLY `no-undef` over app/ lib/ config/, using the
// repo's eslint.config.mjs for parsers and globals (browser + node for app/
// and lib/, node for config/). Prints every hit as `file:line name`; exit 1 on
// any. Runs in `prebuild`, so a Vercel build fails on this class of bug.
//
// Optional: --file <path> --as <repo path> lints one file's text as if it sat
// at <repo path> (same globals). Used to prove the rule bites on a scratch
// copy of an old route.js without touching the tree.
import { ESLint } from "eslint";
import fs from "node:fs";
import path from "node:path";

const RULE = "no-undef";
const TARGETS = ["app", "lib", "config"];

const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i === -1 ? null : process.argv[i + 1];
};
const file = arg("--file");
const as = arg("--as");
if ((file && !as) || (as && !file)) {
  console.error("validate-no-undef: --file and --as go together");
  process.exit(2);
}

const eslint = new ESLint({
  // Force the rule on even if a later config edit drops it; report nothing else.
  overrideConfig: { rules: { [RULE]: "error" } },
  ruleFilter: ({ ruleId }) => ruleId === RULE,
});

const results = file
  ? await eslint.lintText(fs.readFileSync(file, "utf8"), { filePath: path.resolve(as) })
  : await eslint.lintFiles(TARGETS);

const hits = [];
let fatal = 0;
for (const r of results) {
  const rel = path.relative(process.cwd(), r.filePath).split(path.sep).join("/");
  for (const m of r.messages) {
    if (m.ruleId === RULE) {
      const name = /'([^']+)'/.exec(m.message)?.[1] ?? m.message;
      hits.push(`${rel}:${m.line} ${name}`);
    } else if (m.fatal) {
      // A file that does not parse is not checked: that must fail too.
      fatal++;
      hits.push(`${rel}:${m.line ?? 0} PARSE ERROR ${m.message}`);
    }
  }
}

const scope = file ? `${file} as ${as}` : TARGETS.join("/ ") + "/";
if (hits.length) {
  for (const h of hits) console.log(h);
  console.log(`validate-no-undef: FAILED - ${hits.length} hit(s)${fatal ? ` (${fatal} parse error(s))` : ""} over ${results.length} file(s) in ${scope}`);
  process.exit(1);
}
console.log(`validate-no-undef: PASSED - 0 hits over ${results.length} file(s) in ${scope}`);
