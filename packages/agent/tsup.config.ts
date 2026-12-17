import { defineConfig } from 'tsup';

export default defineConfig({
  // `playground-cli` is the bin entry; its shebang is added by the banner below.
  entry: ['src/index.ts', 'src/playground-cli.ts'],
  format: ['esm', 'cjs'],
  dts: true,
  sourcemap: true,
  clean: true,
  target: 'es2022',
  outExtension: ({ format }) => ({ js: format === 'cjs' ? '.cjs' : '.js' }),
  // Applies to every entry (same as packages/proxy); a leading shebang is inert in a module.
  banner: { js: '#!/usr/bin/env node' },
});
