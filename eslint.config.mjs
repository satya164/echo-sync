import { defineConfig } from 'eslint/config';
import { recommended, typechecked } from 'eslint-config-satya164';
import format from 'eslint-plugin-format';

export default defineConfig(
  { ignores: ['dist/**', '.playwright-mcp/**', 'package-lock.json'] },
  {
    files: ['**/*.{js,jsx,cjs,mjs,ts,tsx,cts,mts}'],
    extends: [recommended, typechecked],
  },
  {
    files: ['src/**/*.ts'],
    languageOptions: {
      parserOptions: {
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  ...[
    ['**/*.css', 'css'],
    ['**/*.html', 'html'],
    ['**/*.json', 'json'],
    ['**/*.md', 'markdown'],
    ['**/*.{yml,yaml}', 'yaml'],
  ].map(([files, parser]) => ({
    files: [files],
    languageOptions: { parser: format.parserPlain },
    plugins: { format },
    rules: { 'format/prettier': ['error', { parser }] },
  }))
);
