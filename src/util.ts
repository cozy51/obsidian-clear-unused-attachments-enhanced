import { FileSystemAdapter, Platform, Vault } from 'obsidian';

export const IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'gif', 'svg', 'bmp', 'webp', 'avif', 'ico', 'tif', 'tiff'];
export const DOCUMENT_EXTENSIONS = ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt'];
export const MEDIA_EXTENSIONS = ['mp3', 'mp4', 'wav', 'avi', 'mov', 'mkv', 'flac', 'm4a', 'ogg', 'webm', '3gp'];

/** 利用者が処理をキャンセルしたことを表す。 */
export class CancelledError extends Error {}

export function throwIfAborted(signal: AbortSignal): void {
    if (signal.aborted) throw new CancelledError('cancelled');
}

/** 画面の描画と操作を妨げないよう、制御を一度戻す。 */
export function yieldToUi(): Promise<void> {
    return new Promise((resolve) => window.setTimeout(resolve, 0));
}

export function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/** 比較用のキー。macOS の NFD 表記や大文字小文字の違いを吸収する。 */
export function toKey(value: string): string {
    return value.normalize('NFC').toLowerCase();
}

export function baseName(path: string): string {
    return path.slice(path.lastIndexOf('/') + 1);
}

export function dirName(path: string): string {
    const cut = path.lastIndexOf('/');
    return cut < 0 ? '' : path.slice(0, cut);
}

/** フォルダを基準に相対パスを解決する。Vault の外に出る場合は null を返す。 */
export function joinPath(folder: string, relative: string): string | null {
    const segments: string[] = [];
    for (const part of [...folder.split('/'), ...relative.split('/')]) {
        if (part === '' || part === '.') continue;
        if (part === '..') {
            if (segments.length === 0) return null;
            segments.pop();
        } else {
            segments.push(part);
        }
    }
    return segments.join('/');
}

/** フォルダ一覧の入力値を解析する。Vault 直下は '' で表す。 */
export function parseFolders(value: string): string[] {
    const folders = value
        .split(/[,\n]/)
        .map((f) => f.trim())
        .filter((f) => f.length > 0)
        .map((f) => f.split('/').filter((p) => p !== '' && p !== '.').join('/'));
    return Array.from(new Set(folders));
}

/** 拡張子一覧の入力値を解析する。 */
export function parseExtensions(value: string): string[] {
    const exts = value
        .split(/[,，、\s]+/)
        .map((e) => e.trim().toLowerCase().replace(/^\*?\./, ''))
        .filter((e) => e.length > 0);
    return Array.from(new Set(exts));
}

export function isInFolder(filePath: string, folder: string, includeSubfolders: boolean): boolean {
    const parent = toKey(dirName(filePath));
    const target = toKey(folder);
    if (parent === target) return true;
    return includeSubfolders && (target === '' || parent.startsWith(target + '/'));
}

export function formatBytes(bytes: number): string {
    const units = ['B', 'KB', 'MB', 'GB'];
    let value = bytes;
    let unit = 0;
    // 四捨五入で「1024 KB」のような表示にならないよう、1023.5 で繰り上げる
    while (value >= 1023.5 && unit < units.length - 1) {
        value /= 1024;
        unit++;
    }
    const digits = unit === 0 || value >= 100 ? 0 : value >= 10 ? 1 : 2;
    return `${parseFloat(value.toFixed(digits)).toLocaleString('en-US')} ${units[unit]}`;
}

/**
 * ファイルの実体が Vault の外にあるかを返す（シンボリックリンク対策）。
 * モバイル版の Vault はリンクを含まないため、デスクトップ版だけで確認する。
 */
export async function isOutsideVault(vault: Vault, path: string): Promise<boolean> {
    if (joinPath('', path) !== path) return true;
    const adapter = vault.adapter;
    if (!Platform.isDesktopApp || !(adapter instanceof FileSystemAdapter)) return false;
    const load = (window as unknown as { require?: (id: string) => unknown }).require;
    if (!load) return false;
    const fs = load('fs') as typeof import('fs');
    const { sep } = load('path') as typeof import('path');
    try {
        const root = await fs.promises.realpath(adapter.getBasePath());
        const real = await fs.promises.realpath(adapter.getFullPath(path));
        return !real.startsWith(root.endsWith(sep) ? root : root + sep);
    } catch {
        // 実体を確認できないファイルは、安全のため Vault 外と同じ扱いにする
        return true;
    }
}
