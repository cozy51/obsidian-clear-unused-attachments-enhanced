import { App, getFrontMatterInfo, parseYaml, Stat, TextFileView, TFile } from 'obsidian';
import {
    dirName,
    isInFolder,
    isOutsideVault,
    joinPath,
    throwIfAborted,
    toKey,
    yieldToUi,
} from './util';

/*
 * 参照の判定は 2 段階で行う。
 *
 *   1. 参照として解釈できる記述（リンク、埋め込み、HTML、CSS、YAML、Bases、Canvas）を取り出し、
 *      Obsidian のリンク解決 API とパスの照合で添付ファイルに結び付ける → 「使用中」
 *   2. 1 で解釈できなかった残りの文章に添付ファイル名が現れたら → 「判定保留」（削除対象外）
 *
 * 2 があるため、未対応の記法やリンク切れでも、名前が書かれている限り削除対象にはならない。
 */

/** 参照元になる文書であり、設定にかかわらず削除対象にしない拡張子。 */
export const NEVER_TARGET = new Set(['md', 'canvas', 'base']);

/** 参照を書ける既知のテキスト形式。必ず読み込む。 */
const TEXT_EXTENSIONS = new Set(
    ('md canvas base html htm xhtml css scss less svg txt text log json json5 jsonc jsonl xml yml yaml toml ini csv tsv ' +
        'js mjs cjs ts jsx tsx excalidraw mermaid mmd tex bib org rst adoc opml ics')
        .split(' ')
);

/** 読んでも参照を得られない既知のバイナリ形式。読み込まない。 */
const BINARY_EXTENSIONS = new Set(
    ('png jpg jpeg gif bmp webp avif tif tiff ico heic heif psd ai eps raw cr2 nef arw dng ' +
        'mp3 wav m4a aac flac ogg oga opus aiff wma mp4 webm mov avi mkv flv wmv m4v 3gp mpg mpeg ' +
        'pdf doc docx docm xls xlsx xlsm ppt pptx odt ods odp zip rar 7z tar gz bz2 xz zst epub mobi azw3 ' +
        'ttf otf woff woff2 eot exe msi dll so dylib bin dmg iso apk wasm jar db sqlite sqlite3 ' +
        'dwg dxf step stp iges igs stl sldprt sldasm slddrw 3dxml catpart catproduct catdrawing x_t x_b 3mf glb')
        .split(' ')
);

/** 未知の拡張子は、この大きさまでならテキストとみなして確認する。 */
const UNKNOWN_TEXT_LIMIT = 5 * 1024 * 1024;
const READ_BATCH = 16;
const FRAME_MS = 16;
const MAX_SCAN_ATTEMPTS = 5;

const EXTERNAL = /^(?:[a-z][a-z0-9+.-]*:)?\/\//i;
const EXTERNAL_SCHEME = /^(?:data|mailto|tel|javascript|blob|about):/i;
/** 外部 URL に含まれるファイル名は、Vault 内のファイルへの参照ではない。 */
const WEB_URL = /https?:\/\/[A-Za-z0-9\-._~:/?#@!$&*+=%]+/gi;

const WIKI_LINK = /\[\[([^[\]\n]+)\]\]/g;
const MARKDOWN_LINK =
    /(?:\[[^[\]\n]*)?\]\(\s*(?:<([^<>\n]+)>|([^\s<>()]*(?:\([^\s()]*\)[^\s<>()]*)*))(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?/g;
const LINK_DEFINITION = /^[ \t>]*\[[^[\]\n]+\]:[ \t]*(?:<([^<>\n]+)>|(\S+))/gm;
const HTML_ATTRIBUTE =
    /\b(?:src|href|data|data-src|data-href|poster|background|srcset)\s*=\s*(?:"([^"\n]*)"|'([^'\n]*)'|([^\s"'<>]+))/gi;
const CSS_URL = /url\(\s*(?:"([^"\n]*)"|'([^'\n]*)'|([^)"'\s]+))\s*\)/gi;
const CSS_IMPORT = /@import\s+(?:"([^"\n]*)"|'([^'\n]*)')/gi;
const QUOTED = /"([^"\n]*)"|'([^'\n]*)'/g;

export type HoldReason =
    | { kind: 'mention' | 'dynamic'; source: string }
    | { kind: 'noExtension' }
    | { kind: 'outside' };

/** 検索時点の情報。TFile は改名で中身が変わるため、値を控えておく。 */
export interface AttachmentItem {
    file: TFile;
    path: string;
    name: string;
    extension: string;
    folder: string;
    size: number;
    mtime: number;
    /** 別のフォルダに同名のファイルがある */
    duplicate: boolean;
}

export interface ScanScope {
    folders: string[];
    fileTypes: string[];
    excludedFolders: string[];
    excludeSubfolders: boolean;
    excludedFileTypes: string[];
}

export interface ScanResult {
    scannedCount: number;
    unused: AttachmentItem[];
    held: { item: AttachmentItem; reason: HoldReason }[];
    /** 参照を確認できなかった文書。1 件でもあれば削除を許可しない。 */
    unreadable: string[];
}

export interface ScanOptions {
    signal: AbortSignal;
    onProgress?: (done: number, total: number) => void;
}

interface TextSource {
    path: string;
    extension: string;
    mtime: number;
    size: number;
    read: () => Promise<string>;
}

interface Analysis {
    used: Set<string>;
    mentioned: Set<string>;
    dynamic: Set<string>;
}

export class VaultChangingError extends Error {}

/** Vault 内のファイルを、パスとファイル名で引くための索引。 */
class VaultIndex {
    readonly paths = new Set<string>();
    readonly attachments: TFile[] = [];
    readonly byName = new Map<string, TFile[]>();
    private readonly byPath = new Map<string, TFile[]>();
    /** 拡張子ごとの、実在するファイル名の長さ（長い順）。 */
    private readonly nameLengths = new Map<string, number[]>();
    private readonly extensionPattern: RegExp | null;

    constructor(files: TFile[]) {
        const lengths = new Map<string, Set<number>>();
        for (const file of files) {
            this.paths.add(file.path);
            push(this.byPath, toKey(file.path), file);
            const ext = file.extension.toLowerCase();
            if (NEVER_TARGET.has(ext)) continue;
            this.attachments.push(file);
            const name = toKey(file.name);
            push(this.byName, name, file);
            if (ext === '') continue;
            const key = toKey(file.extension);
            if (!lengths.has(key)) lengths.set(key, new Set());
            lengths.get(key)?.add(name.length);
        }
        for (const [ext, set] of lengths) {
            this.nameLengths.set(ext, Array.from(set).sort((a, b) => b - a));
        }
        const exts = Array.from(lengths.keys()).map((e) => e.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
        this.extensionPattern = exts.length > 0 ? new RegExp(`\\.(${exts.join('|')})(?![a-z0-9])`, 'g') : null;
    }

    lookup(path: string): TFile[] {
        return this.byPath.get(toKey(path)) ?? [];
    }

    /**
     * 文章に現れる添付ファイル名を探す。「.png」などの位置から実在する名前の長さだけ遡って照合するため、
     * 空白や日本語、記号を含む名前でも区切りを推測する必要がない。
     */
    findMentions(text: string, found: Set<string>): void {
        if (!this.extensionPattern) return;
        this.extensionPattern.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = this.extensionPattern.exec(text)) !== null) {
            const end = match.index + match[0].length;
            for (const length of this.nameLengths.get(match[1]) ?? []) {
                const start = end - length;
                if (start < 0) continue;
                // 「photo1.png」の中の「1.png」のような、別の名前の一部は無視する
                if (start > 0 && /[a-z0-9]/.test(text[start - 1])) continue;
                for (const file of this.byName.get(text.slice(start, end)) ?? []) found.add(file.path);
            }
        }
    }
}

export class ReferenceScanner {
    /** 解析結果。更新日時と容量が同じファイルは、再確認のときに読み直さない。 */
    private cache = new Map<string, { mtime: number; size: number; analysis: Analysis }>();
    private index: VaultIndex | null = null;
    private deletedByPlugin = new Set<string>();

    constructor(
        private readonly app: App,
        /** Vault が変更されるたびに増える値を返す。 */
        private readonly getRevision: () => number
    ) {}

    /**
     * 本プラグインによる削除を記録し、残りの解析結果を使い続けられるようにする。
     * 削除イベントは削除処理の途中で届くため、削除の前に呼び出す。
     */
    noteDeletion(path: string): void {
        this.deletedByPlugin.add(path);
    }

    /** 削除に失敗したときに記録を取り消す。 */
    cancelDeletion(path: string): void {
        this.deletedByPlugin.delete(path);
    }

    isOwnDeletion(path: string): boolean {
        return this.deletedByPlugin.has(path);
    }

    clearCache(): void {
        this.cache.clear();
        this.index = null;
        this.deletedByPlugin.clear();
    }

    async scan(scope: ScanScope, options: ScanOptions): Promise<ScanResult> {
        for (let attempt = 0; attempt < MAX_SCAN_ATTEMPTS; attempt++) {
            const revision = this.getRevision();
            const result = await this.scanOnce(scope, options);
            // 検索中に変更があれば確認し直す。変更のないファイルは解析結果を再利用する
            if (revision === this.getRevision()) return result;
        }
        throw new VaultChangingError();
    }

    private async scanOnce(scope: ScanScope, { signal, onProgress }: ScanOptions): Promise<ScanResult> {
        throwIfAborted(signal);
        const index = this.refreshIndex();
        const used = new Set<string>();
        const mentioned = new Map<string, string>();
        const dynamic = new Map<string, string>();
        const unreadable: string[] = [];

        // Obsidian が解決済みのリンク（本文、埋め込み、プロパティ）
        for (const targets of Object.values(this.app.metadataCache.resolvedLinks)) {
            for (const target of Object.keys(targets)) used.add(target);
        }

        const merge = (source: string, analysis: Analysis) => {
            // 自分自身への言及（SVG 内のファイル名など）は参照とみなさない
            for (const p of analysis.used) if (p !== source) used.add(p);
            for (const p of analysis.mentioned) if (p !== source && !mentioned.has(p)) mentioned.set(p, source);
            for (const p of analysis.dynamic) if (p !== source && !dynamic.has(p)) dynamic.set(p, source);
        };

        const sources = [...this.vaultSources(), ...(await this.configSources(unreadable))];
        const alive = new Set(sources.map((s) => s.path));
        for (const path of this.cache.keys()) if (!alive.has(path)) this.cache.delete(path);

        let lastYield = Date.now();
        for (let i = 0; i < sources.length; i += READ_BATCH) {
            const batch = sources.slice(i, i + READ_BATCH);
            const texts = await Promise.all(batch.map((s) => this.readSource(s, unreadable)));
            for (let j = 0; j < batch.length; j++) {
                throwIfAborted(signal);
                const source = batch[j];
                const text = texts[j];
                if (text !== null) {
                    this.cache.set(source.path, {
                        mtime: source.mtime,
                        size: source.size,
                        analysis: this.analyze(source.path, source.extension, text, index),
                    });
                }
                const cached = this.cache.get(source.path);
                if (cached) merge(source.path, cached.analysis);
                if (Date.now() - lastYield > FRAME_MS) {
                    onProgress?.(i + j + 1, sources.length);
                    await yieldToUi();
                    lastYield = Date.now();
                }
            }
        }
        onProgress?.(sources.length, sources.length);

        // 編集中で、まだファイルに保存されていない内容
        for (const { file, text } of this.openEditors()) {
            merge(file.path, this.analyze(file.path, file.extension.toLowerCase(), text, index));
        }

        const result: ScanResult = { scannedCount: 0, unused: [], held: [], unreadable };
        const candidates: AttachmentItem[] = [];
        for (const file of index.attachments) {
            if (!isInScope(file, scope)) continue;
            result.scannedCount++;
            if (used.has(file.path)) continue;
            const item = toItem(file, (index.byName.get(toKey(file.name))?.length ?? 0) > 1);
            const mention = mentioned.get(file.path);
            const formula = dynamic.get(file.path);
            if (mention !== undefined) result.held.push({ item, reason: { kind: 'mention', source: mention } });
            else if (formula !== undefined) result.held.push({ item, reason: { kind: 'dynamic', source: formula } });
            else if (file.extension === '') result.held.push({ item, reason: { kind: 'noExtension' } });
            else candidates.push(item);
        }
        for (let i = 0; i < candidates.length; i += READ_BATCH) {
            throwIfAborted(signal);
            const batch = candidates.slice(i, i + READ_BATCH);
            const outside = await Promise.all(batch.map((c) => isOutsideVault(this.app.vault, c.path)));
            batch.forEach((item, j) => {
                if (outside[j]) result.held.push({ item, reason: { kind: 'outside' } });
                else result.unused.push(item);
            });
        }
        throwIfAborted(signal);
        return result;
    }

    /** ファイル構成が変わったときだけ索引を作り直し、リンク先が変わり得る解析結果を捨てる。 */
    private refreshIndex(): VaultIndex {
        const files = this.app.vault.getFiles();
        const previous = this.index;
        const next = new VaultIndex(files);
        if (previous) {
            const unchanged =
                files.every((f) => previous.paths.has(f.path)) &&
                Array.from(previous.paths).every((p) => next.paths.has(p) || this.deletedByPlugin.has(p));
            if (!unchanged) this.cache.clear();
        }
        this.deletedByPlugin.clear();
        this.index = next;
        return next;
    }

    private vaultSources(): TextSource[] {
        const sources: TextSource[] = [];
        for (const file of this.app.vault.getFiles()) {
            const extension = file.extension.toLowerCase();
            if (BINARY_EXTENSIONS.has(extension)) continue;
            if (!TEXT_EXTENSIONS.has(extension) && file.stat.size > UNKNOWN_TEXT_LIMIT) continue;
            sources.push({
                path: file.path,
                extension,
                mtime: file.stat.mtime,
                size: file.stat.size,
                read: () => this.app.vault.cachedRead(file),
            });
        }
        return sources;
    }

    /** Vault の一覧に現れない設定フォルダのうち、添付ファイルを参照し得る CSS スニペットとブックマーク。 */
    private async configSources(unreadable: string[]): Promise<TextSource[]> {
        const { adapter, configDir } = this.app.vault;
        const paths: string[] = [];
        const snippets = `${configDir}/snippets`;
        try {
            if (await adapter.exists(snippets)) {
                paths.push(...(await adapter.list(snippets)).files.filter((p) => p.toLowerCase().endsWith('.css')));
            }
        } catch (e) {
            console.error('Failed to list snippets', e);
            unreadable.push(snippets);
        }
        paths.push(`${configDir}/bookmarks.json`);

        const sources: TextSource[] = [];
        for (const path of paths) {
            let stat: Stat | null;
            try {
                if (!(await adapter.exists(path))) continue;
                stat = await adapter.stat(path);
            } catch (e) {
                console.error('Failed to stat', path, e);
                stat = null;
            }
            // 存在するのに情報を取得できないファイルは、参照を確認できなかったものとして扱う
            if (!stat) {
                unreadable.push(path);
                continue;
            }
            sources.push({
                path,
                extension: path.slice(path.lastIndexOf('.') + 1).toLowerCase(),
                mtime: stat.mtime,
                size: stat.size,
                read: () => adapter.read(path),
            });
        }
        return sources;
    }

    /** 解析が必要なファイルだけを読む。解析済みまたはバイナリの場合は null を返す。 */
    private async readSource(source: TextSource, unreadable: string[]): Promise<string | null> {
        const cached = this.cache.get(source.path);
        if (cached && cached.mtime === source.mtime && cached.size === source.size) return null;
        this.cache.delete(source.path);
        try {
            const text = await source.read();
            if (!text.slice(0, 1024).includes('\0')) return text;
            // UTF-16 のテキストは NUL を除けば半角の名前を確認できる。未知の形式はバイナリとみなす
            return TEXT_EXTENSIONS.has(source.extension) ? text.replace(/\0/g, '') : null;
        } catch (e) {
            // 検索中に削除されたファイルは、参照元でなくなっただけなので問題にしない
            if (!(await this.app.vault.adapter.exists(source.path).catch(() => true))) return null;
            console.error('Failed to read', source.path, e);
            unreadable.push(source.path);
            return null;
        }
    }

    private openEditors(): { file: TFile; text: string }[] {
        const editors: { file: TFile; text: string }[] = [];
        this.app.workspace.iterateAllLeaves((leaf) => {
            const view = leaf.view;
            if (view instanceof TextFileView && view.file) {
                editors.push({ file: view.file, text: view.getViewData() });
            }
        });
        return editors;
    }

    private analyze(source: string, extension: string, text: string, index: VaultIndex): Analysis {
        const analysis: Analysis = { used: new Set(), mentioned: new Set(), dynamic: new Set() };
        const resolve = (raw: string) => this.resolve(raw, source, index, analysis.used);

        // 構造化された部分は値ごとに調べ、参照と確定できなかった値だけを文章として扱う
        const texts: string[] = [];
        const addValues = (data: unknown) => {
            for (const value of collectStrings(data)) {
                if (!resolve(value)) texts.push(value);
            }
        };
        if (extension === 'md') {
            texts.push(this.splitFrontmatter(text, addValues));
        } else if (extension === 'canvas' || extension === 'base') {
            try {
                if (text.trim() !== '') addValues(extension === 'canvas' ? JSON.parse(text) : parseYaml(text));
            } catch {
                // 構文が壊れていても、文章としてファイル名を探す
                texts.push(text);
            }
        } else {
            texts.push(text);
        }

        const formula = extension === 'base';
        for (const part of texts) {
            if (formula && part.includes('+')) findDynamicPaths(part, index, analysis.dynamic);
            const rest = extractReferences(part, resolve, formula);
            for (const variant of mentionVariants(rest)) index.findMentions(variant, analysis.mentioned);
        }
        for (const path of analysis.used) analysis.mentioned.delete(path);
        return analysis;
    }

    /** フロントマターの値を渡し、本文を返す。解析できない場合は全体を本文として返す。 */
    private splitFrontmatter(text: string, addValues: (data: unknown) => void): string {
        const info = getFrontMatterInfo(text);
        if (!info.exists) return text;
        try {
            addValues(parseYaml(info.frontmatter));
            return text.slice(info.contentStart);
        } catch {
            return text;
        }
    }

    /**
     * 参照先の文字列を Vault 内のファイルに結び付ける。
     * Obsidian・HTML・CSS で基準となるフォルダが異なるため、成立する解釈はすべて使用中とする。
     */
    private resolve(raw: string, source: string, index: VaultIndex, used: Set<string>): boolean {
        const target = raw.trim();
        if (target === '' || target.length > 2000 || target.includes('\n')) return false;
        if (EXTERNAL.test(target) || EXTERNAL_SCHEME.test(target)) return false;

        let resolved = false;
        const folder = dirName(source);
        for (const form of targetForms(target)) {
            const files: TFile[] = [];
            for (const base of [folder, '']) {
                const path = joinPath(base, form);
                if (path) files.push(...index.lookup(path));
            }
            const linked = this.app.metadataCache.getFirstLinkpathDest(form, source);
            if (linked) files.push(linked);
            // API は濁点の合成方法（NFC / NFD）や大文字小文字の違いを吸収しないことがあるため、名前だけの指定を補う
            const named = files.length === 0 ? index.byName.get(toKey(form)) : undefined;
            if (named?.length === 1) files.push(named[0]);
            for (const file of files) {
                resolved = true;
                used.add(file.path);
            }
        }
        return resolved;
    }
}

/* -------------------- 解析の補助 -------------------- */

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
    const list = map.get(key);
    if (list) list.push(value);
    else map.set(key, [value]);
}

function toItem(file: TFile, duplicate: boolean): AttachmentItem {
    return {
        file,
        path: file.path,
        name: file.name,
        extension: file.extension.toLowerCase(),
        folder: dirName(file.path),
        size: file.stat.size,
        mtime: file.stat.mtime,
        duplicate,
    };
}

function isInScope(file: TFile, scope: ScanScope): boolean {
    const ext = file.extension.toLowerCase();
    if (scope.excludedFileTypes.includes(ext)) return false;
    if (scope.fileTypes.length > 0 && !scope.fileTypes.includes(ext)) return false;
    if (scope.folders.length > 0 && !scope.folders.some((f) => isInFolder(file.path, f, true))) return false;
    return !scope.excludedFolders.some((f) => isInFolder(file.path, f, scope.excludeSubfolders));
}

/** 入れ子のデータから、キーを含むすべての文字列を集める。 */
function collectStrings(data: unknown, out: string[] = []): string[] {
    if (typeof data === 'string') {
        out.push(data);
    } else if (Array.isArray(data)) {
        for (const value of data) collectStrings(value, out);
    } else if (data !== null && typeof data === 'object') {
        for (const [key, value] of Object.entries(data)) {
            out.push(key);
            collectStrings(value, out);
        }
    }
    return out;
}

/** 参照として解決できた部分を取り除き、残りの文章を返す。 */
function extractReferences(text: string, resolve: (raw: string) => boolean, quoted: boolean): string {
    const strip = (input: string, pattern: RegExp) =>
        input.replace(pattern, (whole: string, ...args: unknown[]) => {
            const target = args.slice(0, 3).find((a): a is string => typeof a === 'string' && a !== '');
            return target !== undefined && resolve(target) ? ' ' : whole;
        });

    let rest = text;
    if (rest.includes('[[')) rest = strip(rest, WIKI_LINK);
    if (rest.includes('](')) rest = strip(rest, MARKDOWN_LINK);
    if (rest.includes(']:')) rest = strip(rest, LINK_DEFINITION);
    if (rest.includes('=')) {
        rest = rest.replace(HTML_ATTRIBUTE, (whole: string, a?: string, b?: string, c?: string) => {
            const value = a ?? b ?? c ?? '';
            if (resolve(value)) return ' ';
            // srcset="small.png 1x, large.png 2x"
            const parts = value.split(',').map((p) => p.trim().replace(/\s+[\d.]+[wx]$/, ''));
            return parts.map((p) => resolve(p)).every(Boolean) ? ' ' : whole;
        });
    }
    if (/url\(/i.test(rest)) rest = strip(rest, CSS_URL);
    if (/@import/i.test(rest)) rest = strip(rest, CSS_IMPORT);
    if (quoted) rest = strip(rest, QUOTED);
    return rest;
}

/** リンク先の表記から、別名・見出し・クエリ・エンコードを除いた候補を作る。 */
function targetForms(target: string): Set<string> {
    const forms = new Set<string>();
    const pipe = target.indexOf('|');
    // 表の中のリンクは [[a.png\|300]] と書かれる
    const withoutAlias = pipe >= 0 ? [target.slice(0, pipe).replace(/\\$/, '')] : [];
    for (const a of [target, ...withoutAlias]) {
        for (const b of [a, a.split('#')[0], a.split(/[?#]/)[0]]) {
            for (const c of [b, decodeEntities(b), decodePercent(b), decodePercent(decodeEntities(b))]) {
                for (const d of [c, c.replace(/\\([!-/:-@[-`{-~])/g, '$1'), c.replace(/\\/g, '/')]) {
                    const form = d.trim();
                    if (form !== '') forms.add(form);
                }
            }
        }
    }
    return forms;
}

/** ファイル名を探すための表記。エスケープやエンコードがある場合は復元した文章も調べる。 */
function mentionVariants(text: string): string[] {
    const raw = text.replace(WEB_URL, ' ');
    const variants = [toKey(raw)];
    if (/[%&\\]/.test(raw)) {
        const unescaped = raw
            .replace(/\\u([0-9a-f]{4})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
            .replace(/\\([ntr])/g, ' ')
            .replace(/\\([!-/:-@[-`{-~])/g, '$1');
        const decoded = toKey(decodePercent(decodeEntities(unescaped)));
        if (decoded !== variants[0]) variants.push(decoded);
    }
    return variants;
}

function decodePercent(text: string): string {
    if (!text.includes('%')) return text;
    return text.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
        try {
            return decodeURIComponent(run);
        } catch {
            return run;
        }
    });
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decodeEntities(text: string): string {
    if (!text.includes('&')) return text;
    return text.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]+));/gi, (whole, dec?: string, hex?: string, name?: string) => {
        if (name) return ENTITIES[name.toLowerCase()] ?? whole;
        const code = dec ? parseInt(dec, 10) : parseInt(hex ?? '', 16);
        return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    });
}

/**
 * Bases の数式で組み立てられるパスを探す。例：image("covers/" + file.basename + ".jpg")
 * 結果のファイル名は決められないため、該当するフォルダまたは拡張子のファイルをすべて保留する。
 */
function findDynamicPaths(formula: string, index: VaultIndex, found: Set<string>): void {
    const literals = Array.from(formula.matchAll(QUOTED), (m) => m[1] ?? m[2] ?? '');
    const folders = literals.filter((l) => l.endsWith('/')).map((l) => toKey(joinPath('', l) ?? '')).filter((f) => f !== '');
    const extensions = literals.filter((l) => /\.[a-z0-9]{1,10}$/i.test(l)).map((l) => toKey(l.slice(l.lastIndexOf('.') + 1)));
    if (folders.length === 0 && extensions.length === 0) return;
    for (const file of index.attachments) {
        if (folders.length > 0 && !folders.some((f) => toKey(file.path).startsWith(f + '/'))) continue;
        if (extensions.length > 0 && !extensions.includes(toKey(file.extension))) continue;
        found.add(file.path);
    }
}

