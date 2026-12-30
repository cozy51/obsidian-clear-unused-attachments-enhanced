import { App, TFile } from 'obsidian';
import { AttachmentItem, ReferenceScanner, ScanScope } from './references';
import { CancelledError, errorMessage, isOutsideVault, yieldToUi } from './util';

export type DeleteOption = 'obsidian' | 'system' | 'follow' | 'permanent';

export type SkipReason = 'referenced' | 'missing' | 'changed' | 'unverified' | 'outside';

const MAX_CHECKS = 3;

export interface DeleteReport {
    deleted: string[];
    skipped: { path: string; reason: SkipReason }[];
    failed: { path: string; error: string }[];
    notProcessed: string[];
}

/** 実際には完全削除になる設定かを返す。 */
export function isPermanent(app: App, option: DeleteOption): boolean {
    if (option === 'permanent') return true;
    if (option !== 'follow') return false;
    // trashFile() は Obsidian 側が「完全に削除」でも警告しない。確認できない場合も完全削除とみなす
    const vault = app.vault as unknown as { getConfig?: (key: string) => unknown };
    const setting = vault.getConfig?.('trashOption');
    return setting !== 'system' && setting !== 'local';
}

async function deleteOne(app: App, file: TFile, option: DeleteOption): Promise<void> {
    switch (option) {
        case 'permanent':
            await app.vault.delete(file);
            break;
        case 'follow':
            await app.fileManager.trashFile(file);
            break;
        case 'system':
            await app.vault.trash(file, true);
            break;
        case 'obsidian':
            await app.vault.trash(file, false);
            break;
    }
}

export interface DeleteOptions {
    app: App;
    scanner: ReferenceScanner;
    scope: ScanScope;
    option: DeleteOption;
    signal: AbortSignal;
    getRevision: () => number;
    onRecheck?: (done: number, total: number) => void;
    onProgress?: (done: number, total: number) => void;
}

/**
 * 選択されたファイルを削除する。
 * 直前に参照状況を再確認し、削除中に Vault が変更された場合はそのつど確認し直す。
 */
export async function deleteAttachments(items: AttachmentItem[], options: DeleteOptions): Promise<DeleteReport> {
    const { app, scanner, scope, option, signal, getRevision } = options;
    const report: DeleteReport = { deleted: [], skipped: [], failed: [], notProcessed: [] };

    let verified: Set<string> | null = null;
    let verifiedRevision = -1;
    const verify = async () => {
        const revision = getRevision();
        try {
            const result = await scanner.scan(scope, { signal, onProgress: options.onRecheck });
            verified = result.unreadable.length > 0 ? null : new Set(result.unused.map((i) => i.path));
        } catch (e) {
            if (e instanceof CancelledError) throw e;
            console.error('Recheck failed', e);
            verified = null;
        }
        verifiedRevision = revision;
    };

    for (let i = 0; i < items.length; i++) {
        const item = items[i];
        let reason: SkipReason | null = 'unverified';
        try {
            if (signal.aborted) throw new CancelledError();
            // 確認している間にも変更があった場合は、確認し直す
            for (let attempt = 0; attempt < MAX_CHECKS; attempt++) {
                if (verifiedRevision !== getRevision()) await verify();
                reason = await checkItem(app, item, verified);
                if (verifiedRevision === getRevision()) break;
                reason = 'unverified';
            }
        } catch (e) {
            if (!(e instanceof CancelledError)) throw e;
            report.notProcessed = items.slice(i).map((rest) => rest.path);
            return report;
        }
        options.onProgress?.(i + 1, items.length);

        if (reason) {
            report.skipped.push({ path: item.path, reason });
            continue;
        }
        try {
            scanner.noteDeletion(item.path);
            await deleteOne(app, item.file, option);
            report.deleted.push(item.path);
        } catch (e) {
            scanner.cancelDeletion(item.path);
            console.error('Failed to delete', item.path, e);
            report.failed.push({ path: item.path, error: errorMessage(e) });
        }
        if (i % 20 === 19) await yieldToUi();
    }
    return report;
}

async function checkItem(app: App, item: AttachmentItem, verified: Set<string> | null): Promise<SkipReason | null> {
    const { file, path } = item;
    if (file.path !== path || app.vault.getAbstractFileByPath(path) !== file) return 'missing';
    if (file.stat.mtime !== item.mtime || file.stat.size !== item.size) return 'changed';
    if (!verified) return 'unverified';
    if (!verified.has(path)) return 'referenced';
    if (await isOutsideVault(app.vault, path)) return 'outside';
    return null;
}
