import { Modal, Notice, Plugin, TFile } from 'obsidian';
import { deleteAttachments, DeleteReport } from './deletion';
import { setLanguage, t } from './i18n';
import {
    confirm,
    confirmDeletion,
    createResultState,
    ImageModal,
    openFile,
    ProgressModal,
    ReportModal,
    ResultModal,
    ResultState,
    ScopeModal,
} from './modals';
import { AttachmentItem, NEVER_TARGET, ReferenceScanner, ScanScope, VaultChangingError } from './references';
import { DEFAULT_SETTINGS, deleteOptionLabel, normalizeSettings, PluginSettings, PluginSettingsTab } from './settings';
import { deleteTrashEntries, findExpired, listTrash, TrashEntry, TrashLedger, updateLedger } from './trash';
import { CancelledError, errorMessage, formatBytes, IMAGE_EXTENSIONS, parseExtensions, parseFolders } from './util';

interface SavedData {
    settings?: unknown;
    trashLedger?: TrashLedger;
}

export default class ClearUnusedAttachmentsEnhanced extends Plugin {
    settings: PluginSettings = { ...DEFAULT_SETTINGS };
    readonly openModals = new Set<Modal>();

    private trashLedger: TrashLedger = {};
    private ribbonIconEl: HTMLElement | null = null;
    private scanner!: ReferenceScanner;
    private revision = 0;
    private busy = false;
    private lastResult: { state: ResultState; scope: ScanScope } | null = null;

    async onload(): Promise<void> {
        await this.loadSettings();
        this.scanner = new ReferenceScanner(this.app, () => this.revision);
        this.addSettingTab(new PluginSettingsTab(this.app, this));
        this.applyLanguage();

        this.app.workspace.onLayoutReady(() => {
            // 起動時に既存ファイルの数だけ create が発生するため、読み込み後に登録する
            const changed = () => void this.revision++;
            this.registerEvent(this.app.vault.on('create', changed));
            this.registerEvent(this.app.vault.on('modify', changed));
            this.registerEvent(this.app.vault.on('rename', changed));
            // ファイルが消えると、同名の別ファイルがリンク先になることがある
            this.registerEvent(
                this.app.vault.on('delete', (file) => {
                    if (!this.scanner.isOwnDeletion(file.path)) this.revision++;
                })
            );
            this.registerEvent(this.app.workspace.on('editor-change', changed));
            if (this.settings.trashCleanupEnabled) void this.observeTrash();
        });
    }

    onunload(): void {
        // 進行中の処理は、進捗ウィンドウを閉じることでキャンセルされる
        for (const modal of Array.from(this.openModals)) modal.close();
        this.lastResult = null;
        this.scanner.clearCache();
    }

    async loadSettings(): Promise<void> {
        const saved = (await this.loadData()) as SavedData | null;
        this.settings = normalizeSettings(saved?.settings);
        this.trashLedger = saved?.trashLedger ?? {};
    }

    async saveSettings(): Promise<void> {
        await this.saveData({ settings: this.settings, trashLedger: this.trashLedger });
    }

    async onExternalSettingsChange(): Promise<void> {
        await this.loadSettings();
        this.applyLanguage();
    }

    /** 表示言語を切り替え、登録済みのコマンド名とアイコンにも反映する。 */
    applyLanguage(): void {
        setLanguage(this.settings.language);
        const i18n = t();
        this.addCommand({
            id: 'clear-attachments',
            name: i18n.commandClearAttachments,
            callback: () => this.startScan(),
        });
        this.addCommand({
            id: 'clear-images',
            name: i18n.commandClearImages,
            callback: () => this.startScan(IMAGE_EXTENSIONS.join(', ')),
        });
        this.addCommand({
            id: 'cleanup-trash-expired',
            name: i18n.commandCleanupTrash,
            callback: () => void this.runExclusive(() => this.cleanupTrash(true)),
        });
        this.addCommand({
            id: 'show-last-result',
            name: i18n.commandShowLastResult,
            checkCallback: (checking) => {
                if (!this.lastResult || this.busy) return false;
                if (!checking) this.showResult();
                return true;
            },
        });
        this.refreshRibbonIcon();
    }

    refreshRibbonIcon(): void {
        this.ribbonIconEl?.remove();
        this.ribbonIconEl = this.settings.ribbonIcon
            ? this.addRibbonIcon('image-minus', t().commandClearAttachments, () => this.startScan())
            : null;
    }

    async previewFile(file: TFile, resultModal: Modal): Promise<void> {
        if (IMAGE_EXTENSIONS.includes(file.extension.toLowerCase())) new ImageModal(this, file).open();
        else await openFile(this.app, file, resultModal);
    }

    private startScan(fileTypes: string | null = null): void {
        if (!this.app.workspace.layoutReady) {
            new Notice(t().noticeNotReady);
            return;
        }
        new ScopeModal(this, fileTypes, (folders, types) => {
            void this.runExclusive(() => this.scan(folders, types));
        }).open();
    }

    /** 検索と削除が同時に動かないようにする。 */
    private async runExclusive(task: () => Promise<void>): Promise<void> {
        if (this.busy) {
            new Notice(t().noticeBusy);
            return;
        }
        this.busy = true;
        try {
            await task();
        } finally {
            this.busy = false;
        }
    }

    private async scan(folders: string[], fileTypes: string[]): Promise<void> {
        const i18n = t();
        const scope: ScanScope = {
            folders,
            fileTypes,
            excludedFolders: parseFolders(this.settings.excludedFolders),
            excludeSubfolders: this.settings.excludeSubfolders,
            excludedFileTypes: [...parseExtensions(this.settings.excludedFileTypes), ...NEVER_TARGET],
        };
        const progress = new ProgressModal(this, i18n.progressScanTitle, i18n.buttonCancelScan);
        progress.open();
        try {
            const result = await this.scanner.scan(scope, {
                signal: progress.signal,
                onProgress: (done, total) => progress.update(i18n.progressReading(done, total), done, total),
            });
            this.lastResult = { state: createResultState(result, this.settings.autoSelect), scope };
            this.showResult();
        } catch (e) {
            if (e instanceof CancelledError) new Notice(i18n.noticeScanCancelled);
            else if (e instanceof VaultChangingError) new Notice(i18n.noticeVaultChanging);
            else {
                console.error('Scan failed', e);
                new Notice(i18n.noticeScanFailed(errorMessage(e)));
            }
        } finally {
            progress.close();
        }
    }

    private showResult(): void {
        if (!this.lastResult) return;
        const { state, scope } = this.lastResult;
        new ResultModal(this, state, (items, modal) => {
            void this.runExclusive(() => this.confirmAndDelete(items, scope, modal));
        }).open();
    }

    private async confirmAndDelete(items: AttachmentItem[], scope: ScanScope, modal: ResultModal): Promise<void> {
        const i18n = t();
        // 確認後に設定が変わっても、確認した方法で削除する
        const option = this.settings.deleteOption;
        if (!(await confirmDeletion(this, items))) return;
        modal.close();
        this.lastResult = null;

        const progress = new ProgressModal(this, i18n.progressDeleteTitle, i18n.buttonCancelDelete);
        progress.open();
        let report: DeleteReport;
        try {
            report = await deleteAttachments(items, {
                app: this.app,
                scanner: this.scanner,
                scope,
                option,
                signal: progress.signal,
                getRevision: () => this.revision,
                onRecheck: (done, total) => progress.update(i18n.progressRechecking, done, total),
                onProgress: (done, total) => progress.update(i18n.progressDeleting(done, total), done, total),
            });
        } catch (e) {
            console.error('Deletion failed', e);
            new Notice(i18n.noticeDeleteFailed(errorMessage(e)));
            return;
        } finally {
            progress.close();
        }

        new Notice(
            report.notProcessed.length > 0
                ? i18n.noticeDeleteCancelled(report.deleted.length)
                : i18n.noticeDeleteResult(report.deleted.length, report.skipped.length, report.failed.length)
        );
        this.showReport(i18n.reportTitle, report, deleteOptionLabel(option));
        if (this.settings.trashCleanupEnabled && report.deleted.length > 0) await this.cleanupTrash(false);
    }

    private showReport(title: string, report: DeleteReport, methodLabel: string): void {
        const hasProblem = report.skipped.length + report.failed.length + report.notProcessed.length > 0;
        if (this.settings.showLogs || hasProblem) new ReportModal(this, title, report, methodLabel).open();
    }

    /** .trash 内のファイルを確認し、最初に確認した日時を記録する。 */
    async observeTrash(): Promise<TrashEntry[]> {
        try {
            const entries = await listTrash(this.app);
            const ledger = updateLedger(this.trashLedger, entries, Date.now());
            if (JSON.stringify(ledger) !== JSON.stringify(this.trashLedger)) {
                this.trashLedger = ledger;
                await this.saveSettings();
            }
            return entries;
        } catch (e) {
            console.error('Failed to read .trash', e);
            new Notice(t().noticeTrashFailed(errorMessage(e)));
            return [];
        }
    }

    /** 期限切れのファイルを、確認のうえで完全削除する。 */
    private async cleanupTrash(manual: boolean): Promise<void> {
        const i18n = t();
        const days = this.settings.trashCleanupDays;
        const expired = findExpired(await this.observeTrash(), this.trashLedger, days, Date.now());
        if (expired.length === 0) {
            if (manual) new Notice(i18n.noticeTrashEmpty(days));
            return;
        }
        const size = formatBytes(expired.reduce((sum, e) => sum + e.size, 0));
        const confirmed = await confirm(this, {
            title: i18n.permanentTitle,
            messages: [i18n.trashConfirmMessage(expired.length, size, days)],
            paths: expired.map((e) => e.path),
            confirmLabel: i18n.buttonPermanentDelete,
            acknowledge: i18n.permanentAcknowledge,
        });
        if (!confirmed) return;
        const report = await deleteTrashEntries(this.app, expired);
        await this.observeTrash();
        new Notice(i18n.noticeTrashResult(report.deleted.length, report.skipped.length, report.failed.length));
        this.showReport(i18n.trashReportTitle, report, i18n.optionPermanent);
    }
}
