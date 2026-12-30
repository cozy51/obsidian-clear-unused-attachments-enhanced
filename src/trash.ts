import { App } from 'obsidian';
import { DeleteReport } from './deletion';
import { errorMessage, isOutsideVault } from './util';

const TRASH_FOLDER = '.trash';
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * .trash 内のファイルを最初に確認した日時。
 * ゴミ箱へ移動しても更新日時は変わらないため、更新日時だけで期限を判断すると、
 * 古いファイルが移動した直後に完全削除されてしまう。
 */
export type TrashLedger = Record<string, { firstSeen: number; mtime: number; size: number }>;

export interface TrashEntry {
    path: string;
    mtime: number;
    size: number;
}

export async function listTrash(app: App): Promise<TrashEntry[]> {
    // .trash は隠しフォルダのため vault.getFiles() には含まれない
    const { adapter } = app.vault;
    if (!(await adapter.exists(TRASH_FOLDER))) return [];
    const entries: TrashEntry[] = [];
    const pending = [TRASH_FOLDER];
    for (let folder = pending.pop(); folder !== undefined; folder = pending.pop()) {
        const listed = await adapter.list(folder);
        for (const path of listed.files) {
            const stat = await adapter.stat(path);
            if (stat) entries.push({ path, mtime: stat.mtime, size: stat.size });
        }
        for (const child of listed.folders) {
            // Vault 外へのリンクはたどらない
            if (!(await isOutsideVault(app.vault, child))) pending.push(child);
        }
    }
    return entries;
}

/** 新しく見つかったファイルを記録し、なくなったファイルを取り除く。 */
export function updateLedger(ledger: TrashLedger, entries: TrashEntry[], now: number): TrashLedger {
    const next: TrashLedger = {};
    for (const { path, mtime, size } of entries) {
        const known = Object.prototype.hasOwnProperty.call(ledger, path) ? ledger[path] : undefined;
        const same = known && known.mtime === mtime && known.size === size;
        next[path] = same ? known : { firstSeen: now, mtime, size };
    }
    return next;
}

export function findExpired(entries: TrashEntry[], ledger: TrashLedger, days: number, now: number): TrashEntry[] {
    return entries.filter((e) => ledger[e.path] && now - ledger[e.path].firstSeen >= days * DAY_MS);
}

export async function deleteTrashEntries(app: App, entries: TrashEntry[]): Promise<DeleteReport> {
    const report: DeleteReport = { deleted: [], skipped: [], failed: [], notProcessed: [] };
    const { adapter } = app.vault;
    for (const { path, mtime, size } of entries) {
        try {
            const stat = await adapter.stat(path);
            if (!stat) {
                report.skipped.push({ path, reason: 'missing' });
            } else if (stat.mtime !== mtime || stat.size !== size) {
                report.skipped.push({ path, reason: 'changed' });
            } else if (!path.startsWith(TRASH_FOLDER + '/') || (await isOutsideVault(app.vault, path))) {
                report.skipped.push({ path, reason: 'outside' });
            } else {
                await adapter.remove(path);
                report.deleted.push(path);
            }
        } catch (e) {
            console.error('Failed to delete', path, e);
            report.failed.push({ path, error: errorMessage(e) });
        }
    }
    return report;
}
