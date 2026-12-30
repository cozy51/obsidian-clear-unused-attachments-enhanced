import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'url';

export default defineConfig({
    test: { environment: 'jsdom', include: ['tests/**/*.test.ts'] },
    // obsidian パッケージは型定義のみのため、テストではモックに置き換える
    resolve: { alias: { obsidian: fileURLToPath(new URL('./tests/obsidian-mock.ts', import.meta.url)) } },
});
