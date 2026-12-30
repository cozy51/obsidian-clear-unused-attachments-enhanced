import { App, ButtonComponent, Modal, Notice, Platform, setIcon, Setting, TFile } from 'obsidian';
import type ClearUnusedAttachmentsEnhanced from './main';
import { DeleteReport, isPermanent, SkipReason } from './deletion';
import { formatDate, t } from './i18n';
import { AttachmentItem, HoldReason, ScanResult } from './references';
import { deleteOptionLabel, findMissingFolders } from './settings';
import {
    DOCUMENT_EXTENSIONS,
    errorMessage,
    formatBytes,
    IMAGE_EXTENSIONS,
    MEDIA_EXTENSIONS,
    parseExtensions,
    parseFolders,
    toKey,
} from './util';

/** 一度に描画する行数。スクロールに合わせて追加する。 */
const ROWS_PER_PAGE = 100;
/** 補助的な一覧に表示する上限。 */
const MAX_LIST_ITEMS = 500;

const totalSize = (items: { size: number }[]) => items.reduce((sum, i) => sum + i.size, 0);

/** 開いているウィンドウを記録し、プラグインの無効化時に閉じられるようにする。 */
abstract class BaseModal extends Modal {
    constructor(protected readonly plugin: ClearUnusedAttachmentsEnhanced) {
        super(plugin.app);
        this.modalEl.addClass('cuae-modal');
    }

    onOpen(): void {
        this.plugin.openModals.add(this);
        this.render();
    }

    onClose(): void {
        this.plugin.openModals.delete(this);
        this.contentEl.empty();
    }

    protected abstract render(): void;
}

/** 検索範囲の指定 */
export class ScopeModal extends BaseModal {
    constructor(
        plugin: ClearUnusedAttachmentsEnhanced,
        private readonly initialFileTypes: string | null,
        private readonly onSubmit: (folders: string[], fileTypes: string[]) => void
    ) {
        super(plugin);
    }

    protected render(): void {
        const { contentEl } = this;
        const { settings } = this.plugin;
        const i18n = t();
        this.setTitle(i18n.scopeTitle);
        contentEl.createEl('p', { cls: 'cuae-hint', text: i18n.scopeHint });

        let folders = settings.defaultFolders;
        let fileTypes = this.initialFileTypes ?? settings.defaultFileTypes;

        const warningEl = createDiv({ cls: 'cuae-warnings' });
        const updateWarnings = () => {
            warningEl.empty();
            const warn = (text: string) => warningEl.createDiv({ cls: 'cuae-warning', text });
            const missing = findMissingFolders(this.app, parseFolders(folders));
            if (missing.length > 0) warn(i18n.warnFolderNotFound(missing.join(', ')));
            const missingExcluded = findMissingFolders(this.app, parseFolders(settings.excludedFolders));
            if (missingExcluded.length > 0) warn(i18n.warnExcludedFolderNotFound(missingExcluded.join(', ')));
            const excluded = parseExtensions(settings.excludedFileTypes);
            const conflicts = parseExtensions(fileTypes).filter((e) => excluded.includes(e));
            if (conflicts.length > 0) warn(i18n.warnTypesExcluded(conflicts.join(', ')));
        };

        let folderInput: HTMLTextAreaElement;
        let typeInput: HTMLInputElement;
        new Setting(contentEl)
            .setName(i18n.labelTargetFolders)
            .setDesc(i18n.labelTargetFoldersHint)
            .setClass('cuae-field')
            .addTextArea((c) => {
                folderInput = c.inputEl;
                c.inputEl.rows = 2;
                c.setPlaceholder(i18n.placeholderFolders)
                    .setValue(folders)
                    .onChange((value) => {
                        folders = value;
                        updateWarnings();
                    });
            });
        new Setting(contentEl)
            .setName(i18n.labelTargetFileTypes)
            .setDesc(i18n.labelTargetFileTypesHint)
            .setClass('cuae-field')
            .addText((c) => {
                typeInput = c.inputEl;
                c.setPlaceholder(i18n.placeholderFileTypes)
                    .setValue(fileTypes)
                    .onChange((value) => {
                        fileTypes = value;
                        updateWarnings();
                    });
            });

        const setTypes = (extensions: string[]) => {
            fileTypes = typeInput.value = extensions.join(', ');
            updateWarnings();
        };
        new Setting(contentEl)
            .setName(i18n.labelQuickSelect)
            .setClass('cuae-field')
            .addButton((c) => c.setButtonText(i18n.buttonAllImages).onClick(() => setTypes(IMAGE_EXTENSIONS)))
            .addButton((c) => c.setButtonText(i18n.buttonAllDocuments).onClick(() => setTypes(DOCUMENT_EXTENSIONS)))
            .addButton((c) => c.setButtonText(i18n.buttonAllMedia).onClick(() => setTypes(MEDIA_EXTENSIONS)))
            .addButton((c) =>
                c.setButtonText(i18n.buttonClear).onClick(() => {
                    folders = folderInput.value = '';
                    setTypes([]);
                })
            );

        contentEl.append(warningEl);
        updateWarnings();

        new Setting(contentEl)
            .setClass('cuae-actions')
            .addButton((c) => c.setButtonText(i18n.buttonCancel).onClick(() => this.close()))
            .addButton((c) =>
                c
                    .setButtonText(i18n.buttonStartScan)
                    .setCta()
                    .onClick(() => {
                        this.close();
                        this.onSubmit(parseFolders(folders), parseExtensions(fileTypes));
                    })
            );
    }
}

/** 検索と削除の進捗。閉じた場合も処理をキャンセルする。 */
export class ProgressModal extends BaseModal {
    private readonly controller = new AbortController();
    private messageEl!: HTMLElement;
    private barEl!: HTMLProgressElement;

    constructor(
        plugin: ClearUnusedAttachmentsEnhanced,
        private readonly title: string,
        private readonly cancelLabel: string
    ) {
        super(plugin);
    }

    get signal(): AbortSignal {
        return this.controller.signal;
    }

    protected render(): void {
        this.setTitle(this.title);
        this.messageEl = this.contentEl.createEl('p', { attr: { role: 'status' } });
        this.barEl = this.contentEl.createEl('progress', { cls: 'cuae-progress' });
        new Setting(this.contentEl)
            .setClass('cuae-actions')
            .addButton((c) => c.setButtonText(this.cancelLabel).onClick(() => this.close()));
    }

    update(message: string, done: number, total: number): void {
        this.messageEl.setText(message);
        this.barEl.max = Math.max(total, 1);
        this.barEl.value = done;
    }

    onClose(): void {
        this.controller.abort();
        super.onClose();
    }
}

type SortKey = 'nameAsc' | 'nameDesc' | 'sizeDesc' | 'sizeAsc' | 'mtimeDesc' | 'mtimeAsc';

const compareNames = new Intl.Collator('ja', { numeric: true, sensitivity: 'base' }).compare;
const COMPARATORS: Record<SortKey, (a: AttachmentItem, b: AttachmentItem) => number> = {
    nameAsc: (a, b) => compareNames(a.name, b.name) || compareNames(a.path, b.path),
    nameDesc: (a, b) => compareNames(b.name, a.name) || compareNames(b.path, a.path),
    sizeDesc: (a, b) => b.size - a.size,
    sizeAsc: (a, b) => a.size - b.size,
    mtimeDesc: (a, b) => b.mtime - a.mtime,
    mtimeAsc: (a, b) => a.mtime - b.mtime,
};

/** 一覧の状態。ウィンドウを閉じても選択を引き継げるよう、画面とは別に保持する。 */
export interface ResultState {
    result: ScanResult;
    selected: Set<string>;
    query: string;
    folder: string | null;
    extension: string | null;
    sort: SortKey;
}

export function createResultState(result: ScanResult, autoSelect: boolean): ResultState {
    const selected = autoSelect ? result.unused.filter((i) => !i.duplicate).map((i) => i.path) : [];
    return { result, selected: new Set(selected), query: '', folder: null, extension: null, sort: 'nameAsc' };
}

/** 検索結果の一覧 */
export class ResultModal extends BaseModal {
    private visible: AttachmentItem[] = [];
    private rendered = 0;
    private listEl!: HTMLElement;
    private selectedCountEl!: HTMLElement;
    private selectedSizeEl!: HTMLElement;
    private selectAllButton: HTMLButtonElement | null = null;
    private deleteButton: ButtonComponent | null = null;

    constructor(
        plugin: ClearUnusedAttachmentsEnhanced,
        private readonly state: ResultState,
        private readonly onDelete: (items: AttachmentItem[], modal: ResultModal) => void
    ) {
        super(plugin);
        this.modalEl.addClass('cuae-result-modal');
    }

    protected render(): void {
        const { contentEl, state } = this;
        const { result } = state;
        const i18n = t();
        this.setTitle(i18n.resultTitle);

        const summary = contentEl.createDiv({ cls: 'cuae-summary' });
        const stat = (label: string, value: string) => {
            const el = summary.createDiv({ cls: 'cuae-stat' });
            el.createDiv({ cls: 'cuae-stat-label', text: label });
            return el.createDiv({ cls: 'cuae-stat-value', text: value });
        };
        stat(i18n.summaryScanned, i18n.countFiles(result.scannedCount));
        stat(i18n.summaryUnused, i18n.countFiles(result.unused.length));
        this.selectedCountEl = stat(i18n.summarySelected, '');
        stat(i18n.summaryReclaimable, formatBytes(totalSize(result.unused)));
        this.selectedSizeEl = stat(i18n.summarySelectedSize, '');

        if (result.unreadable.length > 0) {
            const box = contentEl.createDiv({ cls: 'cuae-alert' });
            box.createEl('strong', { cls: 'cuae-warning', text: i18n.unreadableTitle });
            box.createDiv({ text: i18n.unreadableHint });
            appendList(box, result.unreadable);
        }

        if (result.unused.length > 0) {
            this.renderControls(contentEl);
            this.renderTable(contentEl);
        } else {
            contentEl.createEl('p', { cls: 'cuae-empty', text: i18n.noUnused });
        }
        this.renderHeld(contentEl);

        const actions = new Setting(contentEl)
            .setClass('cuae-actions')
            .addButton((c) => c.setButtonText(i18n.buttonClose).onClick(() => this.close()));
        if (result.unused.length > 0) {
            actions.addButton((c) => {
                this.deleteButton = c;
                c.setWarning().onClick(() => {
                    const items = result.unused.filter((i) => state.selected.has(i.path));
                    if (items.length > 0) this.onDelete(items, this);
                });
            });
            this.applyFilter();
        }
        this.updateSelection();
    }

    private renderControls(parent: HTMLElement): void {
        const { state } = this;
        const { unused } = state.result;
        const i18n = t();
        const filters = parent.createDiv({ cls: 'cuae-controls' });

        const search = filters.createEl('input', {
            type: 'search',
            cls: 'cuae-search',
            attr: { placeholder: i18n.searchPlaceholder, 'aria-label': i18n.searchPlaceholder },
        });
        search.value = state.query;
        search.addEventListener('input', () => {
            state.query = search.value;
            this.applyFilter();
        });

        const select = (label: string, options: [string, string][], value: string, onChange: (value: string) => void) => {
            const el = filters.createEl('select', { cls: 'dropdown', attr: { 'aria-label': label } });
            for (const [key, text] of options) el.createEl('option', { value: key, text });
            el.value = value;
            el.addEventListener('change', () => {
                onChange(el.value);
                this.applyFilter();
            });
        };
        // 値の先頭に記号を付け、「すべて」（空文字）と Vault 直下（空のパス）を区別する
        const optionsOf = (values: string[], all: string, empty: string): [string, string][] => [
            ['', all],
            ...Array.from(new Set(values)).sort(compareNames).map((v): [string, string] => [`=${v}`, v || empty]),
        ];
        const encode = (value: string | null) => (value === null ? '' : `=${value}`);
        const decode = (value: string) => (value === '' ? null : value.slice(1));
        select(
            i18n.filterExt,
            optionsOf(unused.map((i) => i.extension), i18n.optionAllExts, ''),
            encode(state.extension),
            (v) => (state.extension = decode(v))
        );
        select(
            i18n.filterFolder,
            optionsOf(unused.map((i) => i.folder), i18n.optionAllFolders, i18n.rootFolder),
            encode(state.folder),
            (v) => (state.folder = decode(v))
        );
        select(
            i18n.sortLabel,
            [
                ['nameAsc', i18n.sortNameAsc],
                ['nameDesc', i18n.sortNameDesc],
                ['sizeDesc', i18n.sortSizeDesc],
                ['sizeAsc', i18n.sortSizeAsc],
                ['mtimeDesc', i18n.sortMtimeDesc],
                ['mtimeAsc', i18n.sortMtimeAsc],
            ],
            state.sort,
            (v) => (state.sort = v as SortKey)
        );

        const buttons = parent.createDiv({ cls: 'cuae-controls' });
        this.selectAllButton = buttons.createEl('button', { text: i18n.selectAll });
        this.selectAllButton.addEventListener('click', () => {
            for (const item of this.visible) state.selected.add(item.path);
            this.updateSelection();
        });
        buttons.createEl('button', { text: i18n.deselectAll }).addEventListener('click', () => {
            state.selected.clear();
            this.updateSelection();
        });
    }

    private renderTable(parent: HTMLElement): void {
        const i18n = t();
        const table = parent.createDiv({ cls: 'cuae-table' });
        const header = table.createDiv({ cls: 'cuae-row cuae-header', attr: { 'aria-hidden': 'true' } });
        header.createDiv();
        for (const text of [
            i18n.columnName,
            i18n.columnExt,
            i18n.columnFolder,
            i18n.columnSize,
            i18n.columnMtime,
            i18n.columnAction,
        ]) {
            header.createDiv({ text });
        }
        this.listEl = table.createDiv({ cls: 'cuae-list' });
        table.addEventListener('scroll', () => {
            if (table.scrollTop + table.clientHeight > table.scrollHeight - 400) this.renderMore();
        });
        // 行ごとにイベントを登録せず、一覧全体で受け取る
        this.listEl.addEventListener('change', (event) => {
            const input = event.target as HTMLInputElement;
            const item = this.visible[Number(input.dataset.index)];
            if (!item) return;
            if (input.checked) this.state.selected.add(item.path);
            else this.state.selected.delete(item.path);
            this.updateSelection();
        });
        this.listEl.addEventListener('click', (event) => {
            const button = (event.target as HTMLElement).closest<HTMLElement>('button[data-index]');
            const item = button && this.visible[Number(button.dataset.index)];
            if (item) void this.plugin.previewFile(item.file, this);
        });
    }

    private applyFilter(): void {
        const { state } = this;
        const query = toKey(state.query.trim());
        this.visible = state.result.unused
            .filter(
                (i) =>
                    (query === '' || toKey(i.name).includes(query)) &&
                    (state.folder === null || i.folder === state.folder) &&
                    (state.extension === null || i.extension === state.extension)
            )
            .sort(COMPARATORS[state.sort]);
        this.rendered = 0;
        this.listEl.empty();
        if (this.listEl.parentElement) this.listEl.parentElement.scrollTop = 0;
        if (this.visible.length === 0) this.listEl.createDiv({ cls: 'cuae-empty', text: t().noMatch });
        this.renderMore();
        const filtered = this.visible.length !== state.result.unused.length;
        this.selectAllButton?.setText(filtered ? t().selectAllFiltered : t().selectAll);
    }

    private renderMore(): void {
        const i18n = t();
        const end = Math.min(this.rendered + ROWS_PER_PAGE, this.visible.length);
        const fragment = createFragment();
        for (let i = this.rendered; i < end; i++) {
            const item = this.visible[i];
            const index = String(i);
            const row = fragment.createDiv({ cls: 'cuae-row' });
            const checkbox = row.createEl('input', {
                type: 'checkbox',
                attr: { 'data-index': index, 'aria-label': i18n.selectFile(item.name) },
            });
            checkbox.checked = this.state.selected.has(item.path);
            const name = row.createDiv({ cls: 'cuae-name', attr: { title: item.path } });
            name.createSpan({ text: item.name });
            if (item.duplicate) {
                name.createSpan({ cls: 'cuae-tag', text: i18n.duplicateTag, attr: { title: i18n.duplicateHint } });
            }
            row.createDiv({ cls: 'cuae-ext', text: item.extension });
            row.createDiv({ cls: 'cuae-folder', text: item.folder || i18n.rootFolder });
            row.createDiv({ cls: 'cuae-size', text: formatBytes(item.size) });
            row.createDiv({ cls: 'cuae-mtime', text: formatDate(item.mtime) });
            const isImage = IMAGE_EXTENSIONS.includes(item.extension);
            const label = isImage ? i18n.previewImage : i18n.openFile;
            const button = row.createEl('button', {
                cls: 'clickable-icon cuae-preview-button',
                attr: { 'data-index': index, 'aria-label': `${label}: ${item.name}` },
            });
            setIcon(button, isImage ? 'image' : 'external-link');
        }
        this.listEl.append(fragment);
        this.rendered = end;
    }

    private updateSelection(): void {
        const { state } = this;
        const i18n = t();
        const selected = state.result.unused.filter((i) => state.selected.has(i.path));
        this.selectedCountEl.setText(i18n.countFiles(selected.length));
        this.selectedSizeEl.setText(formatBytes(totalSize(selected)));
        this.listEl?.querySelectorAll<HTMLInputElement>('input[data-index]').forEach((input) => {
            const item = this.visible[Number(input.dataset.index)];
            if (item) input.checked = state.selected.has(item.path);
        });
        if (this.deleteButton) {
            const permanent = isPermanent(this.app, this.plugin.settings.deleteOption);
            this.deleteButton.setButtonText(
                permanent ? i18n.buttonDeletePermanent(selected.length) : i18n.buttonDelete(selected.length)
            );
            this.deleteButton.setDisabled(selected.length === 0 || state.result.unreadable.length > 0);
        }
    }

    private renderHeld(parent: HTMLElement): void {
        const { held } = this.state.result;
        if (held.length === 0) return;
        const i18n = t();
        const details = parent.createEl('details', { cls: 'cuae-details' });
        details.createEl('summary', { text: i18n.heldTitle(held.length) });
        details.createDiv({ cls: 'cuae-hint', text: i18n.heldHint });
        appendList(details, held.map(({ item, reason }) => `${item.path} — ${holdReasonText(reason)}`));
    }
}

function holdReasonText(reason: HoldReason): string {
    const i18n = t();
    switch (reason.kind) {
        case 'mention':
            return i18n.heldMention(reason.source);
        case 'dynamic':
            return i18n.heldDynamic(reason.source);
        case 'noExtension':
            return i18n.heldNoExtension;
        case 'outside':
            return i18n.heldOutside;
    }
}

function appendList(parent: HTMLElement, lines: string[]): void {
    const list = parent.createEl('ul', { cls: 'cuae-lines' });
    for (const line of lines.slice(0, MAX_LIST_ITEMS)) list.createEl('li', { text: line });
    if (lines.length > MAX_LIST_ITEMS) list.createEl('li', { text: t().moreItems(lines.length - MAX_LIST_ITEMS) });
}

export interface ConfirmOptions {
    title: string;
    messages: string[];
    paths: string[];
    confirmLabel: string;
    /** 指定した場合、この文言のチェックを入れるまで実行できない */
    acknowledge?: string;
}

/** 確認画面を表示し、実行が選ばれたかを返す。 */
export function confirm(plugin: ClearUnusedAttachmentsEnhanced, options: ConfirmOptions): Promise<boolean> {
    return new Promise((resolve) => new ConfirmModal(plugin, options, resolve).open());
}

class ConfirmModal extends BaseModal {
    private confirmed = false;

    constructor(
        plugin: ClearUnusedAttachmentsEnhanced,
        private readonly options: ConfirmOptions,
        private readonly resolve: (confirmed: boolean) => void
    ) {
        super(plugin);
        if (options.acknowledge) this.modalEl.addClass('cuae-permanent-modal');
    }

    protected render(): void {
        const { contentEl, options } = this;
        this.setTitle(options.title);
        options.messages.forEach((text, i) =>
            contentEl.createEl('p', { text, cls: options.acknowledge && i === 0 ? 'cuae-warning' : '' })
        );
        appendList(contentEl, options.paths);

        let confirmButton: ButtonComponent | null = null;
        if (options.acknowledge) {
            const label = contentEl.createEl('label', { cls: 'cuae-acknowledge' });
            const checkbox = label.createEl('input', { type: 'checkbox' });
            label.createSpan({ text: options.acknowledge });
            checkbox.addEventListener('change', () => {
                confirmButton?.setDisabled(!checkbox.checked);
            });
        }
        new Setting(contentEl)
            .setClass('cuae-actions')
            .addButton((c) => {
                c.setButtonText(t().buttonCancel).onClick(() => this.close());
                // Enter キーの連打で削除されないよう、初期フォーカスはキャンセルに置く
                window.setTimeout(() => c.buttonEl.focus(), 0);
            })
            .addButton((c) => {
                confirmButton = c;
                c.setButtonText(options.confirmLabel)
                    .setWarning()
                    .setDisabled(options.acknowledge !== undefined)
                    .onClick(() => {
                        this.confirmed = true;
                        this.close();
                    });
            });
    }

    onClose(): void {
        super.onClose();
        this.resolve(this.confirmed);
    }
}

/** 削除の確認。完全削除になる場合は警告とチェックを必須にする。 */
export async function confirmDeletion(plugin: ClearUnusedAttachmentsEnhanced, items: AttachmentItem[]): Promise<boolean> {
    const i18n = t();
    const { deleteOption, confirmDelete } = plugin.settings;
    const size = formatBytes(totalSize(items));
    const paths = items.map((i) => i.path);
    const permanent = isPermanent(plugin.app, deleteOption);

    if (confirmDelete || permanent) {
        const ok = await confirm(plugin, {
            title: i18n.confirmTitle,
            messages: [
                i18n.confirmMessage(items.length, size),
                i18n.confirmDestination(deleteOptionLabel(deleteOption)),
                i18n.confirmRecheck,
            ],
            paths,
            confirmLabel: i18n.buttonConfirmDelete,
        });
        if (!ok) return false;
    }
    if (!permanent) return true;
    return confirm(plugin, {
        title: i18n.permanentTitle,
        messages: [
            i18n.permanentMessage(items.length, size),
            ...(deleteOption === 'follow' ? [i18n.permanentByObsidian] : []),
        ],
        paths,
        confirmLabel: i18n.buttonPermanentDelete,
        acknowledge: i18n.permanentAcknowledge,
    });
}

/** 処理結果 */
export class ReportModal extends BaseModal {
    constructor(
        plugin: ClearUnusedAttachmentsEnhanced,
        private readonly title: string,
        private readonly report: DeleteReport,
        private readonly methodLabel: string
    ) {
        super(plugin);
    }

    protected render(): void {
        const { contentEl, report } = this;
        const i18n = t();
        this.setTitle(this.title);

        const summary = contentEl.createDiv({ cls: 'cuae-summary' });
        const counts: [string, number][] = [
            [i18n.reportDeleted, report.deleted.length],
            [i18n.reportSkipped, report.skipped.length],
            [i18n.reportFailed, report.failed.length],
        ];
        if (report.notProcessed.length > 0) counts.push([i18n.reportNotProcessed, report.notProcessed.length]);
        for (const [label, count] of counts) {
            const el = summary.createDiv({ cls: 'cuae-stat' });
            el.createDiv({ cls: 'cuae-stat-label', text: label });
            el.createDiv({ cls: 'cuae-stat-value', text: i18n.countFiles(count) });
        }
        if (report.notProcessed.length > 0) contentEl.createEl('p', { cls: 'cuae-warning', text: i18n.reportCancelled });

        const skipText: Record<SkipReason, string> = {
            referenced: i18n.skipReferenced,
            missing: i18n.skipMissing,
            changed: i18n.skipChanged,
            unverified: i18n.skipUnverified,
            outside: i18n.skipOutside,
        };
        const section = (title: string, lines: string[]) => {
            if (lines.length === 0) return;
            contentEl.createEl('h4', { text: title });
            appendList(contentEl, lines);
        };
        section(i18n.reportFailedList, report.failed.map((f) => `${f.path} — ${f.error}`));
        section(i18n.reportSkippedList, report.skipped.map((s) => `${s.path} — ${skipText[s.reason]}`));
        section(i18n.reportDeletedList, report.deleted);

        contentEl.createDiv({ cls: 'cuae-hint', text: i18n.reportDestination(this.methodLabel) });
        contentEl.createDiv({ cls: 'cuae-hint', text: i18n.reportFinishedAt(formatDate(Date.now())) });
        new Setting(contentEl)
            .setClass('cuae-actions')
            .addButton((c) => c.setButtonText(i18n.buttonClose).setCta().onClick(() => this.close()));
    }
}

/** 画像のプレビュー */
export class ImageModal extends BaseModal {
    constructor(
        plugin: ClearUnusedAttachmentsEnhanced,
        private readonly file: TFile
    ) {
        super(plugin);
        this.modalEl.addClass('cuae-image-modal');
    }

    protected render(): void {
        const { contentEl, file } = this;
        this.setTitle(file.name);
        const image = contentEl.createEl('img', {
            attr: { src: this.app.vault.getResourcePath(file), alt: file.name },
        });
        image.addEventListener('error', () => {
            image.replaceWith(createEl('p', { text: t().previewFailed }));
        });
        contentEl.createDiv({ cls: 'cuae-hint', text: `${file.path}（${formatBytes(file.stat.size)}）` });
    }
}

interface InternalApp extends App {
    openWithDefaultApp?: (path: string) => Promise<void> | void;
    viewRegistry?: { getTypeByExtension?: (extension: string) => string | undefined };
}

/**
 * 画像以外を Obsidian の標準機能で開く。
 * デスクトップ版は別ウィンドウで開き、一覧を表示したまま確認できるようにする。
 */
export async function openFile(app: App, file: TFile, resultModal: Modal): Promise<void> {
    const { viewRegistry, openWithDefaultApp } = app as InternalApp;
    const supported = viewRegistry?.getTypeByExtension?.(file.extension.toLowerCase());
    try {
        if (viewRegistry?.getTypeByExtension && !supported && openWithDefaultApp) {
            await openWithDefaultApp.call(app, file.path);
        } else if (Platform.isDesktopApp) {
            await app.workspace.openPopoutLeaf().openFile(file);
        } else {
            resultModal.close();
            await app.workspace.getLeaf('tab').openFile(file);
            new Notice(t().returnToResultHint);
        }
    } catch (e) {
        console.error('Failed to open', file.path, e);
        new Notice(t().noticeOpenFailed(errorMessage(e)));
    }
}

