// batch 263 — swaps `@supabase/supabase-js` and `stripe` for in-memory stubs (scripts/lib/route-stubs.mjs) so a
// validator can EXECUTE the assess GET handler with no database and no network. Registered from inside the validator
// (module.register), on top of the alias loader. Dev tooling only — never part of the app runtime.
import { pathToFileURL, fileURLToPath } from 'url';
import { resolve as pathResolve, dirname } from 'path';

const STUBS = pathToFileURL(pathResolve(dirname(fileURLToPath(import.meta.url)), 'route-stubs.mjs')).href;

export async function resolve(specifier, context, next) {
  if (specifier === '@supabase/supabase-js') return { url: `${STUBS}?m=supabase`, shortCircuit: true };
  if (specifier === 'stripe') return { url: `${STUBS}?m=stripe`, shortCircuit: true };
  return next(specifier, context);
}
