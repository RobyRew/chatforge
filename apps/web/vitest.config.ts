import { defineConfig } from 'vitest/config';

// Unit tests for the web app's pure modules (formatting, payload parsing, search). Components and the chat client
// are exercised in the browser against the local dev server (docs/development.md).
export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    environment: 'node',
  },
});
