import { describe, expect, it } from 'vitest';
import { deleteAttachments, DeleteOption, isPermanent } from '../src/deletion';
import { FakeApp } from './obsidian-mock';
import { asApp, createScanner, SCOPE } from './helpers';

async function setup(files: Record<string, string>) {
    const app = new FakeApp(files);
    const scanner = createScanner(app);
    const controller = new AbortController();
    const { unused } = await scanner.scan(SCOPE, { signal: controller.signal });
    const remove = (option: DeleteOption = 'obsidian') =>
        deleteAttachments(unused, {
            app: asApp(app),
            scanner,
            scope: SCOPE,
            option,
            signal: controller.signal,
            getRevision: () => app.revision,
        });
    return { app, controller, remove };
}

describe('削除', () => {
    it('検索だけでは削除しない', async () => {
        const { app } = await setup({ 'a.png': '1' });
        expect(app.files.size).toBe(1);
    });

    it.each([
        ['obsidian', false],
        ['system', true],
    ] as const)('%s のゴミ箱へ移動する', async (option, system) => {
        const { app, remove } = await setup({ 'a.png': '1' });
        expect((await remove(option)).deleted).toEqual(['a.png']);
        expect(app.trashed).toEqual([{ path: 'a.png', system }]);
        expect(app.permanentlyDeleted).toEqual([]);
    });

    it('検索後に追加された参照があれば削除しない', async () => {
        const { app, remove } = await setup({ 'n.md': '', 'a.png': '1', 'b.png': '1' });
        app.write('n.md', '![[a.png]]');
        const report = await remove();
        expect(report.deleted).toEqual(['b.png']);
        expect(report.skipped).toEqual([{ path: 'a.png', reason: 'referenced' }]);
    });

    it('削除中に追加された参照も確認する', async () => {
        const { app, remove } = await setup({ 'n.md': '', 'a.png': '1', 'b.png': '1' });
        app.onDelete = () => app.write('n.md', '![[b.png]]');
        const report = await remove();
        expect(report.deleted).toEqual(['a.png']);
        expect(report.skipped).toEqual([{ path: 'b.png', reason: 'referenced' }]);
    });

    it('削除中に別のファイルが外部で削除され、リンク先が変わった場合は確認し直す', async () => {
        const { app, remove } = await setup({ 'n.md': '![[a.png]]', 'a.png': '1', '0.png': '1', 'x/a.png': '1' });
        app.onDelete = () => app.deleteExternally('a.png');
        const report = await remove();
        expect(report.deleted).toEqual(['0.png']);
        expect(report.skipped).toEqual([{ path: 'x/a.png', reason: 'referenced' }]);
    });

    it('本プラグインによる削除では文書を読み直さない', async () => {
        const { app, remove } = await setup({ 'n.md': '', 'a.png': '1', 'b.png': '1' });
        app.readCount = 0;
        expect((await remove()).deleted).toEqual(['a.png', 'b.png']);
        expect(app.readCount).toBe(0);
        expect(app.revision).toBe(3);
    });

    it('検索後に変更・移動されたファイルは削除しない', async () => {
        const { app, remove } = await setup({ 'a.png': '1', 'b.png': '1' });
        app.write('a.png', 'changed');
        app.files.delete('b.png');
        const report = await remove();
        expect(report.deleted).toEqual([]);
        expect(report.skipped.map((s) => s.reason)).toEqual(['changed', 'missing']);
    });

    it('参照を再確認できない場合は削除しない', async () => {
        const { app, remove } = await setup({ 'n.md': '', 'a.png': '1' });
        app.write('n.md', 'x');
        app.failReads.add('n.md');
        expect((await remove()).skipped).toEqual([{ path: 'a.png', reason: 'unverified' }]);
    });

    it('失敗しても残りを処理し、理由を報告する', async () => {
        const { app, remove } = await setup({ 'a.png': '1', 'b.png': '1' });
        app.failDeletes.add('a.png');
        const report = await remove();
        expect(report.failed).toEqual([{ path: 'a.png', error: 'EBUSY' }]);
        expect(report.deleted).toEqual(['b.png']);
    });

    it('途中で中止できる', async () => {
        const { app, controller, remove } = await setup({ 'a.png': '1', 'b.png': '1' });
        app.onDelete = () => controller.abort();
        const report = await remove();
        expect(report.deleted).toEqual(['a.png']);
        expect(report.notProcessed).toEqual(['b.png']);
    });
});

describe('完全削除の判定', () => {
    it.each([
        ['permanent', 'local', true],
        ['obsidian', 'none', false],
        ['follow', 'none', true],
        ['follow', undefined, true],
        ['follow', 'system', false],
        ['follow', 'local', false],
    ] as const)('%s / Obsidian の設定 %s → %s', (option, trashOption, expected) => {
        const app = new FakeApp({});
        app.trashOption = trashOption;
        expect(isPermanent(asApp(app), option)).toBe(expected);
    });
});
