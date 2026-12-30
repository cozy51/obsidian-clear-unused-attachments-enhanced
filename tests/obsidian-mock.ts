import { parse } from 'yaml';

/** テスト用の最小限の Obsidian。ファイルはすべてメモリ上にあり、実際のファイルは操作しない。 */

export const moment = { locale: () => 'ja' };
export const Platform = { isDesktopApp: false };
export const parseYaml = (text: string) => parse(text);

export function getFrontMatterInfo(content: string) {
    const match = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(content);
    return match
        ? { exists: true, frontmatter: match[1], from: 4, to: 4 + match[1].length, contentStart: match[0].length }
        : { exists: false, frontmatter: '', from: 0, to: 0, contentStart: 0 };
}

export class FileSystemAdapter {}
export class TextFileView {
    constructor(
        public file: TFile,
        private data: string
    ) {}
    getViewData() {
        return this.data;
    }
}
export class Plugin {}
export class PluginSettingTab {}
export class Setting {}
export class Modal {}
export class Notice {}
export const setIcon = () => {};
export const normalizePath = (path: string) => path;

export class TFile {
    name = '';
    extension = '';
    stat = { mtime: 1, ctime: 1, size: 0 };
    constructor(public path: string) {
        this.name = path.slice(path.lastIndexOf('/') + 1);
        const dot = this.name.lastIndexOf('.');
        this.extension = dot > 0 ? this.name.slice(dot + 1) : '';
    }
}

const dir = (path: string) => path.slice(0, Math.max(path.lastIndexOf('/'), 0));

export class FakeApp {
    files = new Map<string, TFile>();
    contents = new Map<string, string>();
    hidden = new Map<string, { text: string; mtime: number }>();
    trashed: { path: string; system: boolean }[] = [];
    permanentlyDeleted: string[] = [];
    readCount = 0;
    failReads = new Set<string>();
    failDeletes = new Set<string>();
    failStats = new Set<string>();
    editors: TextFileView[] = [];
    trashOption: unknown = 'local';
    revision = 0;
    onRead: (path: string) => void = () => {};
    onDelete: (path: string) => void = () => {};

    constructor(initial: Record<string, string>) {
        for (const [path, text] of Object.entries(initial)) this.write(path, text);
    }

    write(path: string, text: string) {
        if (path.startsWith('.')) {
            this.hidden.set(path, { text, mtime: ++this.revision });
            return;
        }
        const file = this.files.get(path) ?? new TFile(path);
        this.files.set(path, file);
        this.contents.set(path, text);
        file.stat = { mtime: ++this.revision, ctime: 1, size: text.length };
    }

    /** 削除イベント。main.ts と同じく、本プラグイン以外による削除だけを変更として数える。 */
    isOwnDeletion: (path: string) => boolean = () => false;

    deleteExternally(path: string) {
        this.files.delete(path);
        if (!this.isOwnDeletion(path)) this.revision++;
    }

    private remove(file: TFile) {
        if (this.failDeletes.has(file.path)) throw new Error('EBUSY');
        this.deleteExternally(file.path);
        this.onDelete(file.path);
    }

    workspace = {
        iterateAllLeaves: (callback: (leaf: { view: unknown }) => void) => this.editors.forEach((view) => callback({ view })),
    };

    metadataCache = {
        resolvedLinks: {} as Record<string, Record<string, number>>,
        // Obsidian と同様に、完全一致 → 相対パス → パス末尾の一致（短いパス優先）で解決する
        getFirstLinkpathDest: (link: string, source: string): TFile | null => {
            const key = link.toLowerCase().replace(/^\//, '');
            const all = Array.from(this.files.values());
            const find = (path: string) =>
                all.find((f) => [path, `${path}.md`].includes(f.path.toLowerCase())) ?? null;
            const suffix = all
                .filter((f) => [`/${key}`, `/${key}.md`].some((s) => f.path.toLowerCase().endsWith(s)))
                .sort((a, b) => a.path.length - b.path.length);
            return find(key) ?? find(`${dir(source).toLowerCase()}/${key}`) ?? suffix[0] ?? null;
        },
    };

    fileManager = {
        trashFile: async (file: TFile) => {
            this.remove(file);
            this.trashed.push({ path: file.path, system: this.trashOption === 'system' });
        },
    };

    vault = {
        configDir: '.obsidian',
        getFiles: () => Array.from(this.files.values()),
        getAbstractFileByPath: (path: string) => this.files.get(path) ?? null,
        getConfig: () => this.trashOption,
        cachedRead: async (file: TFile) => {
            this.readCount++;
            this.onRead(file.path);
            if (this.failReads.has(file.path)) throw new Error('EIO');
            return this.contents.get(file.path) ?? '';
        },
        trash: async (file: TFile, system: boolean) => {
            this.remove(file);
            this.trashed.push({ path: file.path, system });
        },
        delete: async (file: TFile) => {
            this.remove(file);
            this.permanentlyDeleted.push(file.path);
        },
        adapter: {
            exists: async (path: string) =>
                this.files.has(path) ||
                this.hidden.has(path) ||
                Array.from(this.hidden.keys()).some((p) => p.startsWith(path + '/')),
            list: async (path: string) => {
                const inside = Array.from(this.hidden.keys()).filter((p) => p.startsWith(path + '/'));
                const folders = new Set(
                    inside.filter((p) => dir(p) !== path).map((p) => `${path}/${p.slice(path.length + 1).split('/')[0]}`)
                );
                return { files: inside.filter((p) => dir(p) === path), folders: Array.from(folders) };
            },
            stat: async (path: string) => {
                if (this.failStats.has(path)) throw new Error('EIO');
                const file = this.hidden.get(path);
                return file ? { type: 'file', mtime: file.mtime, ctime: 1, size: file.text.length } : null;
            },
            read: async (path: string) => this.hidden.get(path)?.text ?? '',
            remove: async (path: string) => {
                if (this.failDeletes.has(path)) throw new Error('EBUSY');
                this.hidden.delete(path);
                this.permanentlyDeleted.push(path);
            },
        },
    };
}
