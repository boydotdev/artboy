// Run the full experiment matrix: every prompt variant (or just the named one)
// × every trace image except the held-out exemplar (mary-keitany*), running
// SEQUENTIALLY and skipping combos whose result JSON already exists (resumable).
//   npx tsx run-all.ts [variantName] [model]
// With a model argument, results land in out/results/<variant>@<model-short>/
// so phase-2 cheap-model runs get their own report columns.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { columnName, loadMeta, loadVariants, MODEL, runOne } from './run-one';

const OUT = path.join(__dirname, 'out');

async function main() {
  const variantArg = process.argv[2];
  const model = process.argv[3] || MODEL;
  const allVariants = await loadVariants();
  const variants = variantArg ? allVariants.filter((v) => v.name === variantArg) : allVariants;
  if (!variants.length) {
    console.error(`no variant "${variantArg}" (have: ${allVariants.map((v) => v.name).join(', ')})`);
    process.exit(1);
  }
  const recs = loadMeta().filter((r) => !r.slug.startsWith('mary-keitany'));

  for (const variant of variants) {
    const col = columnName(variant.name, model);
    for (const rec of recs) {
      const resultFile = path.join(OUT, 'results', col, rec.slug + '.json');
      if (fs.existsSync(resultFile)) {
        console.log(`skip ${rec.slug} [${col}] — result exists`);
        continue;
      }
      try {
        await runOne(rec, variant, 8, model);
      } catch (err) {
        console.error(`FAILED ${rec.slug} [${col}]: ${(err as Error).message}`);
      }
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
