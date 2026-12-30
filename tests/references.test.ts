import { describe, expect, it } from 'vitest';
import { CancelledError } from '../src/util';
import { FakeApp, TextFileView } from './obsidian-mock';
import { createScanner, held, scan, SCOPE, unused } from './helpers';

const signal = () => new AbortController().signal;

/** [説明, 参照元のパス, 参照元の内容, 添付ファイル] — いずれも「使用中」と確定できること */
const USED: [string, string, string, string][] = [
    ['Wiki リンク', 'a.md', '[[図.png]]', 'x/図.png'],
    ['Wiki 埋め込みと表示サイズ', 'a.md', '![[Pasted image 2026.png|300]]', 'x/Pasted image 2026.png'],
    ['表の中の Wiki リンク', 'a.md', '| ![[a.png\\|300]] |', 'x/a.png'],
    ['見出し付きリンク', 'a.md', '[[資料.pdf#page=3]]', 'x/資料.pdf'],
    ['# を含むファイル名', 'a.md', '![](<x/a#1.png>)', 'x/a#1.png'],
    ['Markdown リンク', 'n/a.md', '[資料](../x/a.pdf "題名")', 'x/a.pdf'],
    ['Markdown 画像（空白）', 'a.md', '![](<x/a b.png>)', 'x/a b.png'],
    ['Markdown 画像（括弧）', 'a.md', '![](x/a(1).png)', 'x/a(1).png'],
    ['参照形式のリンク', 'a.md', '![図][r]\n\n[r]: x/a.png', 'x/a.png'],
    ['URL エンコード', 'a.md', '![](x/%E5%9B%B3%20%E9%9D%A2.png)', 'x/図 面.png'],
    ['名前に % を含むファイル', 'a.md', '![[a%20b.png]]', 'x/a%20b.png'],
    ['Vault ルート基準', 'n/m/a.md', '![](/x/a.png)', 'x/a.png'],
    ['NFD 表記のファイル名', 'a.md', '![[ガイド.png]]', 'x/ガイド.png'.normalize('NFD')],
    ['大文字の拡張子', 'a.md', '![[photo.png]]', 'x/photo.PNG'],
    ['YAML のパス', 'a.md', '---\ncover: x/a.png\n---\n', 'x/a.png'],
    ['YAML のリンク', 'a.md', '---\ncover: "[[a.png]]"\n---\n', 'x/a.png'],
    ['YAML の引用符なしリンク', 'a.md', '---\ncover: [[a.png]]\n---\n', 'x/a.png'],
    ['YAML のリスト', 'a.md', '---\nimages:\n  - x/a.png\n---\n', 'x/a.png'],
    ['YAML の入れ子', 'a.md', '---\na:\n  b:\n    - c: "![[a.png]]"\n---\n', 'x/a.png'],
    ['HTML の img', 'n/a.md', '<img width="1" src="../x/a.png">', 'x/a.png'],
    ['HTML の引用符なし属性', 'a.md', '<img src=x/a.png>', 'x/a.png'],
    ['HTML のファイルリンク', 'a.md', "<a href='x/a%20b.zip'>x</a>", 'x/a b.zip'],
    ['HTML の実体参照', 'a.md', '<img src="x/a&amp;b.png">', 'x/a&b.png'],
    ['HTML の srcset', 'a.md', '<img srcset="x/a.png 1x, x/a.png 2x">', 'x/a.png'],
    ['HTML ファイル', 'w/i.html', '<video poster="../x/a.png">', 'x/a.png'],
    ['CSS の url()', 'c/s.css', '.a{background:url( "../x/a.png" )}', 'x/a.png'],
    ['HTML 内のスタイル', 'a.md', '<div style="background:url(x/a.png)">', 'x/a.png'],
    ['CSS スニペット', '.obsidian/snippets/s.css', 'a{background:url(x/a.png)}', 'x/a.png'],
    ['SVG 内の画像', 'x/f.svg', '<image xlink:href="a.png"/>', 'x/a.png'],
    ['Bases の数式', 'v.base', "formulas:\n  img: 'image(\"x/a.png\")'\n", 'x/a.png'],
    ['Bases の値', 'v.base', 'views:\n  - type: cards\n    image: x/a.png\n', 'x/a.png'],
    ['Canvas のファイル', 'c.canvas', '{"nodes":[{"type":"file","file":"x/a.png"}]}', 'x/a.png'],
    ['Canvas の背景', 'c.canvas', '{"nodes":[{"type":"group","background":"x/a.png"}]}', 'x/a.png'],
    ['Canvas のテキスト', 'c.canvas', '{"nodes":[{"type":"text","text":"見て\\n![[a.png]]"}]}', 'x/a.png'],
    ['CRLF のノート', 'a.md', 'x\r\n![[a.png]]\r\n', 'x/a.png'],
];

describe('参照の検出', () => {
    it.each(USED)('%s', async (_name, source, text, attachment) => {
        const result = await scan({ [source]: text, [attachment]: '1', 'x/未使用.dat': '1' });
        expect(unused(result).filter((p) => !p.endsWith('.svg'))).toEqual(['x/未使用.dat']);
        expect(held(result)).toEqual([]);
    });

    it('metadataCache で解決済みのリンクを使用中とする', async () => {
        const app = new FakeApp({ 'a.md': '', 'x/a.png': '1' });
        app.metadataCache.resolvedLinks = { 'a.md': { 'x/a.png': 1 } };
        expect(unused(await createScanner(app).scan(SCOPE, { signal: signal() }))).toEqual([]);
    });

    it('保存前の編集内容にある参照を使用中とする', async () => {
        const app = new FakeApp({ 'a.md': '', 'x/a.png': '1' });
        app.editors = [new TextFileView(app.files.get('a.md')!, '![[a.png]]')];
        expect(unused(await createScanner(app).scan(SCOPE, { signal: signal() }))).toEqual([]);
    });
});

describe('同名ファイル', () => {
    const files = { 'x/a.png': '1', 'y/a.png': '2' };

    it('リンク先を特定できる場合は、もう一方だけを未使用とし、同名の印を付ける', async () => {
        const result = await scan({ ...files, 'n.md': '![a.png](y/a.png)' });
        expect(unused(result)).toEqual(['x/a.png']);
        expect(result.unused[0].duplicate).toBe(true);
    });

    it('どちらを指すか分からない場合は両方を保留する', async () => {
        const result = await scan({ ...files, 'n.md': '![[old/a.png]]' });
        expect(unused(result)).toEqual([]);
        expect(held(result)).toEqual(['x/a.png', 'y/a.png']);
    });
});

/** 確実に判断できず、削除対象にしないもの */
const HELD: [string, string, string, string][] = [
    ['文章中のファイル名', 'a.md', 'Pasted image 1.png を参照', 'x/Pasted image 1.png'],
    ['日本語に続くファイル名', 'a.md', '画像は図 面.pngです', 'x/図 面.png'],
    ['リンク切れ', 'a.md', '![[移動前/a.png]]', 'x/a.png'],
    ['空白を含む不正な Markdown リンク', 'a.md', '![](x/a b.png)', 'x/a b.png'],
    ['スクリプト', 's.js', 'const p = "assets/a.png"', 'x/a.png'],
    ['JSON の Unicode エスケープ', 'd.json', '{"p":"\\u56f3.png"}', 'x/図.png'],
    ['obsidian:// の URI', 'a.md', 'obsidian://open?file=x%2F%E5%9B%B3.png', 'x/図.png'],
    ['ブックマーク', '.obsidian/bookmarks.json', '{"items":[{"type":"file","path":"x/a.pdf"}]}', 'x/a.pdf'],
    ['壊れた Canvas', 'c.canvas', '{"nodes":[{"file":"x/a.png"', 'x/a.png'],
    ['壊れた YAML', 'a.md', '---\na: [x/a.png\nb: : :\n---\n', 'x/a.png'],
    ['Bases で組み立てるパス', 'v.base', "formulas:\n  i: 'image(\"x/\" + file.basename + \".jpg\")'\n", 'x/何か.jpg'],
    ['拡張子なし', 'a.md', '', 'x/LICENSE'],
];

describe('判定の保留', () => {
    it.each(HELD)('%s', async (_name, source, text, attachment) => {
        const result = await scan({ [source]: text, [attachment]: '1' }, { fileTypes: [attachment.split('.')[1] ?? ''] });
        expect(unused(result)).toEqual([]);
        expect(held(result)).toEqual([attachment]);
    });
});

describe('未使用の判定', () => {
    it('外部 URL と、別の名前の一部は参照とみなさない', async () => {
        const result = await scan({ 'a.md': 'https://example.com/logo.png photo1.png', 'logo.png': '1', '1.png': '1' });
        expect(unused(result)).toEqual(['1.png', 'logo.png']);
    });

    it('自分自身に書かれた名前は参照とみなさない', async () => {
        expect(unused(await scan({ 'f.svg': '<title>f.svg</title>' }))).toEqual(['f.svg']);
    });

    it('ノート、Canvas、Bases は対象にしない', async () => {
        expect((await scan({ 'a.md': '', 'b.canvas': '', 'c.base': '' }, { excludedFileTypes: [] })).scannedCount).toBe(0);
    });
});

describe('検索範囲', () => {
    const files = { 'x/a.png': '1', 'x/sub/b.png': '1', 'xy/c.png': '1', 'x/d.pdf': '1', 'e.png': '1' };
    it('対象フォルダはサブフォルダを含み、名前が前方一致するだけのフォルダは含まない', async () => {
        expect(unused(await scan(files, { folders: ['x'] }))).toEqual(['x/a.png', 'x/d.pdf', 'x/sub/b.png']);
    });
    it('除外フォルダ', async () => {
        expect(unused(await scan(files, { excludedFolders: ['x'] }))).toEqual(['e.png', 'xy/c.png']);
        expect(unused(await scan(files, { excludedFolders: ['x'], excludeSubfolders: false }))).toContain('x/sub/b.png');
    });
    it('対象と除外の拡張子', async () => {
        expect(unused(await scan(files, { fileTypes: ['pdf'] }))).toEqual(['x/d.pdf']);
        expect(unused(await scan(files, { fileTypes: ['pdf'], excludedFileTypes: ['pdf'] }))).toEqual([]);
    });
});

describe('検索処理', () => {
    it('キャンセルできる', async () => {
        const app = new FakeApp({ 'a.md': '', 'b.png': '1' });
        const controller = new AbortController();
        app.onRead = () => controller.abort();
        await expect(createScanner(app).scan(SCOPE, { signal: controller.signal })).rejects.toBeInstanceOf(CancelledError);
    });

    it('読めない文書を報告する', async () => {
        const app = new FakeApp({ 'a.md': '', 'b.png': '1' });
        app.failReads.add('a.md');
        expect((await createScanner(app).scan(SCOPE, { signal: signal() })).unreadable).toEqual(['a.md']);
    });

    it.each(['.obsidian/snippets/s.css', '.obsidian/bookmarks.json'])('%s の情報を取得できない場合も報告する', async (path) => {
        const app = new FakeApp({ [path]: 'url(a.png)', 'a.png': '1' });
        app.failStats.add(path);
        expect((await createScanner(app).scan(SCOPE, { signal: signal() })).unreadable).toEqual([path]);
    });

    it('CSS スニペットやブックマークがなくても検索できる', async () => {
        expect((await scan({ 'a.png': '1' })).unreadable).toEqual([]);
    });

    it('変更のない文書は読み直さず、変更された文書だけを読む', async () => {
        const app = new FakeApp({ 'a.md': '', 'b.md': '', 'c.png': '1' });
        const scanner = createScanner(app);
        expect(unused(await scanner.scan(SCOPE, { signal: signal() }))).toEqual(['c.png']);
        app.readCount = 0;
        app.write('b.md', '![[c.png]]');
        expect(unused(await scanner.scan(SCOPE, { signal: signal() }))).toEqual([]);
        expect(app.readCount).toBe(1);
    });

    it('ファイルの追加でリンク先が変わる場合は解析し直す', async () => {
        const app = new FakeApp({ 'n/a.md': '![[c.png]]', 'x/y/c.png': '1' });
        const scanner = createScanner(app);
        await scanner.scan(SCOPE, { signal: signal() });
        app.write('n/c.png', '1');
        expect(held(await scanner.scan(SCOPE, { signal: signal() }))).toEqual([]);
        expect(unused(await scanner.scan(SCOPE, { signal: signal() }))).toEqual(['x/y/c.png']);
    });

    it('検索中の変更を結果に反映する', async () => {
        const app = new FakeApp({ 'a.md': '', 'b.png': '1' });
        app.onRead = () => {
            app.onRead = () => {};
            app.write('late.md', '![[b.png]]');
        };
        expect(unused(await createScanner(app).scan(SCOPE, { signal: signal() }))).toEqual([]);
    });

    it('極端に長い行でも停止しない', async () => {
        const text = 'data:image/png;base64,' + 'A'.repeat(500_000) + '['.repeat(50_000) + '"src="'.repeat(20_000);
        const started = Date.now();
        await scan({ 'a.md': text, 'b.png': '1' });
        expect(Date.now() - started).toBeLessThan(3000);
    });
});
