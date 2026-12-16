import { defineConfig } from 'tsup';

// shared/sqlite-driver.ts calls createRequire(__filename); ESM output has no
// __filename, so shim it in ESM only — CJS has it natively and redeclaring throws.
const ESM_FILENAME_SHIM =
  "import{fileURLToPath as __soFileURLToPath}from'node:url';" +
  'const __filename=__soFileURLToPath(import.meta.url);';

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    vector: 'src/rag/vectorstore/index.ts',
    fts: 'src/search/index.ts',
    graph: 'src/graph/index.ts',
    layered: 'src/layered/index.ts',
    storage: 'src/storage/index.ts',
    postgres: 'src/postgres/index.ts',
  },
  format: ['esm', 'cjs'],
  dts: true,
  sourcemap: true,
  clean: true,
  target: 'es2022',
  external: ['better-sqlite3', 'sqlite-vec', 'pdf-parse', 'pg'],
  esbuildOptions(options, { format }) {
    if (format === 'esm') options.banner = { js: ESM_FILENAME_SHIM };
  },
  outExtension: ({ format }) => ({ js: format === 'cjs' ? '.cjs' : '.js' }),
});
