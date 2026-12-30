import { describe, expect, it } from 'vitest';
import { setLanguage, t } from '../src/i18n';
import { DEFAULT_SETTINGS, normalizeSettings } from '../src/settings';
import { deleteTrashEntries, findExpired, listTrash, updateLedger } from '../src/trash';
import { formatBytes, joinPath, parseExtensions, parseFolders } from '../src/util';
import { FakeApp } from './obsidian-mock';
import { asApp } from './helpers';

const DAY = 24 * 60 * 60 * 1000;

describe('設定', () => {
    it('初期値は安全側である', () => {
        expect(DEFAULT_SETTINGS).toMatchObject({
            language: 'ja',
            deleteOption: 'obsidian',
            confirmDelete: true,
            autoSelect: false,
            trashCleanupEnabled: false,
        });
    });
    it('不正な値は初期値に戻す', () => {
        const saved = { deleteOption: 'x', trashCleanupDays: 0, confirmDelete: 'no', excludedFolders: 'a' };
        expect(normalizeSettings(saved)).toEqual({ ...DEFAULT_SETTINGS, excludedFolders: 'a' });
        expect(normalizeSettings(null)).toEqual(DEFAULT_SETTINGS);
    });
});

describe('入力値と表示', () => {
    it('フォルダと拡張子を解析する', () => {
        expect(parseFolders(' 添付/画像/ ,/資料\n添付/画像')).toEqual(['添付/画像', '資料']);
        expect(parseExtensions('.PNG、jpg， *.pdf jpg')).toEqual(['png', 'jpg', 'pdf']);
    });
    it('容量の単位を切り替える', () => {
        expect([0, 1023, 1024, 1536, 1048575, 5 * 1024 ** 2, 3.21 * 1024 ** 3].map(formatBytes)).toEqual([
            '0 B',
            '1,023 B',
            '1 KB',
            '1.5 KB',
            '1 MB',
            '5 MB',
            '3.21 GB',
        ]);
    });
    it('Vault の外を指すパスを拒否する', () => {
        expect(joinPath('a/b', '../c.png')).toBe('a/c.png');
        expect(joinPath('a', '../../c.png')).toBeNull();
    });
});

describe('表示言語', () => {
    it('日本語の文字列に未翻訳がない', () => {
        setLanguage('ja');
        for (const [key, value] of Object.entries(t())) {
            const text = typeof value === 'function' ? (value as (...args: unknown[]) => string)(1, 1, 1) : value;
            expect(text, key).toMatch(/[ぁ-んァ-ヶ一-龠]/);
        }
    });
    it('英語に切り替えられる', () => {
        setLanguage('en');
        expect(t().buttonCancel).toBe('Cancel');
        setLanguage('ja');
        expect(t().buttonCancel).toBe('キャンセル');
    });
});

describe('ゴミ箱の整理', () => {
    it('更新日時が古くても、最初に確認した日から数える', async () => {
        const app = new FakeApp({ 'live.png': '1', '.trash/old.png': '1', '.trash/sub/b.png': '1' });
        const entries = await listTrash(asApp(app));
        expect(entries.map((e) => e.path).sort()).toEqual(['.trash/old.png', '.trash/sub/b.png']);
        const start = 1000 * DAY;
        const ledger = updateLedger({}, entries, start);
        expect(findExpired(entries, ledger, 60, start + 59 * DAY)).toEqual([]);
        expect(findExpired(entries, updateLedger(ledger, entries, start + 60 * DAY), 60, start + 60 * DAY)).toHaveLength(2);
    });

    it('同じ名前の別のファイルに置き換わった場合は数え直す', () => {
        const ledger = updateLedger({}, [{ path: '.trash/a', mtime: 1, size: 1 }], 0);
        expect(updateLedger(ledger, [{ path: '.trash/a', mtime: 2, size: 1 }], 99)['.trash/a'].firstSeen).toBe(99);
    });

    it('.trash の外は削除せず、失敗を報告する', async () => {
        const app = new FakeApp({ '.trash/a': '1', '.trash/b': '1', '.other/c': '1' });
        app.failDeletes.add('.trash/a');
        const entries = ['.trash/a', '.trash/b', '.other/c'].map((path) => ({
            path,
            mtime: app.hidden.get(path)!.mtime,
            size: 1,
        }));
        const report = await deleteTrashEntries(asApp(app), entries);
        expect(report.deleted).toEqual(['.trash/b']);
        expect(report.failed).toHaveLength(1);
        expect(report.skipped).toEqual([{ path: '.other/c', reason: 'outside' }]);
    });
});
