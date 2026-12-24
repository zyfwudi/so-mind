import { defineConfig } from 'tsup';

export default defineConfig({
  // `index` is the library surface; `cli` is the bin entry (shebang added below).
  entry: ['src/index.ts', 'src/cli.ts'],
  format: ['esm', 'cjs'],
  dts: true,
  sourcemap: true,
  clean: true,
  target: 'es2022',
  // The bin must be an ESM .js with a shebang; keep .cjs for the library require path.
  outExtension: ({ format }) => ({ js: format === 'cjs' ? '.cjs' : '.js' }),
  banner: { js: '#!/usr/bin/env node' },
});
