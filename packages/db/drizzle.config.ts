import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  schema: './src/schema/index.ts',
  out: './drizzle',
  dialect: 'postgresql',
  // Tables and columns go in snake_case and in TypeScript in camelCase; drizzle
  // does the translation, so the name doesn't have to be repeated in each column.
  casing: 'snake_case',
  dbCredentials: {
    url: process.env['DATABASE_URL'] ?? '',
  },
  strict: true,
  verbose: true,
});
