import { App, normalizePath, PluginSettingTab, Setting } from 'obsidian';
import type ClearUnusedAttachmentsEnhanced from './main';
import { DeleteOption } from './deletion';
import { Language, t } from './i18n';
import { parseExtensions } from './util';

/** Obsidian でよく使われる標準的な添付ファイルの拡張子 */
const STANDARD_EXTENSIONS =
    'png, jpg, jpeg, gif, bmp, svg, webp, avif, ico, mp3, wav, ogg, m4a, flac, aac, mp4, webm, mov, avi, mkv, mpg, mpeg, ' +
    'pdf, zip, rar, 7z, tar, gz, doc, docx, xls, xlsx, ppt, pptx, txt, csv';

export interface PluginSettings {
    language: Language;
    defaultFolders: string;
    defaultFileTypes: string;
    excludedFolders: string;
    excludeSubfolders: boolean;
    excludedFileTypes: string;
    deleteOption: DeleteOption;
    confirmDelete: boolean;
    autoSelect: boolean;
    trashCleanupEnabled: boolean;
    trashCleanupDays: number;
    showLogs: boolean;
    ribbonIcon: boolean;
}

export const DEFAULT_SETTINGS: PluginSettings = {
    language: 'ja',
    defaultFolders: '',
    defaultFileTypes: '',
    excludedFolders: '',
    excludeSubfolders: true,
    // プラグインやスクリプトから名前を書かずに読み込まれることがある形式
    excludedFileTypes: 'html, htm, css, js, mjs, cjs, ts, json, yaml, yml, excalidraw',
    deleteOption: 'obsidian',
    confirmDelete: true,
    autoSelect: false,
    trashCleanupEnabled: false,
    trashCleanupDays: 60,
    showLogs: true,
    ribbonIcon: false,
};

const CHOICES: Partial<Record<keyof PluginSettings, readonly unknown[]>> = {
    language: ['ja', 'en', 'auto'],
    deleteOption: ['obsidian', 'system', 'follow', 'permanent'],
};

/** 保存データのうち、型と値が正しいものだけを採用する。壊れた値は安全な初期値に戻す。 */
export function normalizeSettings(saved: unknown): PluginSettings {
    const settings: Record<string, unknown> = { ...DEFAULT_SETTINGS };
    if (saved !== null && typeof saved === 'object') {
        for (const key of Object.keys(DEFAULT_SETTINGS) as (keyof PluginSettings)[]) {
            const value = (saved as Record<string, unknown>)[key];
            if (typeof value !== typeof DEFAULT_SETTINGS[key]) continue;
            if (CHOICES[key] && !CHOICES[key]?.includes(value)) continue;
            if (key === 'trashCleanupDays' && !(Number.isInteger(value) && (value as number) > 0)) continue;
            settings[key] = value;
        }
    }
    return settings as unknown as PluginSettings;
}

export function deleteOptionLabel(option: DeleteOption): string {
    const i18n = t();
    return {
        obsidian: i18n.optionObsidianTrash,
        system: i18n.optionSystemTrash,
        follow: i18n.optionFollowObsidian,
        permanent: i18n.optionPermanent,
    }[option];
}

type KeysOf<T> = { [K in keyof PluginSettings]: PluginSettings[K] extends T ? K : never }[keyof PluginSettings];

export class PluginSettingsTab extends PluginSettingTab {
    constructor(
        app: App,
        private readonly plugin: ClearUnusedAttachmentsEnhanced
    ) {
        super(app, plugin);
    }

    display(): void {
        const { containerEl, plugin } = this;
        const { settings } = plugin;
        const i18n = t();
        containerEl.empty();
        containerEl.addClass('cuae-settings');

        const heading = (name: string) => new Setting(containerEl).setName(name).setHeading();
        const toggle = (name: string, desc: string, key: KeysOf<boolean>, after?: () => void) =>
            new Setting(containerEl)
                .setName(name)
                .setDesc(desc)
                .addToggle((c) =>
                    c.setValue(settings[key]).onChange(async (value) => {
                        settings[key] = value;
                        await plugin.saveSettings();
                        after?.();
                    })
                );
        const textArea = (
            name: string,
            desc: string,
            placeholder: string,
            key: 'defaultFolders' | 'defaultFileTypes' | 'excludedFolders' | 'excludedFileTypes'
        ) =>
            new Setting(containerEl)
                .setName(name)
                .setDesc(desc)
                .addTextArea((c) => {
                    c.setPlaceholder(placeholder)
                        .setValue(settings[key])
                        .onChange(async (value) => {
                            settings[key] = value;
                            await plugin.saveSettings();
                        });
                    c.inputEl.rows = 3;
                });

        new Setting(containerEl)
            .setName(i18n.settingLanguage)
            .setDesc(i18n.settingLanguageDesc)
            .addDropdown((c) =>
                c
                    .addOptions({ ja: '日本語', en: 'English', auto: i18n.optionLanguageAuto })
                    .setValue(settings.language)
                    .onChange(async (value) => {
                        settings.language = value as Language;
                        await plugin.saveSettings();
                        plugin.applyLanguage();
                        this.display();
                    })
            );

        heading(i18n.sectionDefaultScope);
        textArea(i18n.settingDefaultFolders, i18n.settingDefaultFoldersDesc, i18n.placeholderFolders, 'defaultFolders');
        textArea(i18n.settingDefaultFileTypes, i18n.settingDefaultFileTypesDesc, i18n.placeholderFileTypes, 'defaultFileTypes');

        heading(i18n.sectionExclusions);
        textArea(i18n.settingExcludedFolders, i18n.settingExcludedFoldersDesc, i18n.placeholderExcludedFolders, 'excludedFolders');
        toggle(i18n.settingExcludeSubfolders, i18n.settingExcludeSubfoldersDesc, 'excludeSubfolders');
        textArea(
            i18n.settingExcludedFileTypes,
            i18n.settingExcludedFileTypesDesc,
            i18n.placeholderFileTypes,
            'excludedFileTypes'
        ).addExtraButton((c) =>
            c
                .setIcon('list-plus')
                .setTooltip(i18n.buttonFillStandardTypes)
                .onClick(async () => {
                    settings.excludedFileTypes = parseExtensions(`${settings.excludedFileTypes}, ${STANDARD_EXTENSIONS}`).join(', ');
                    await plugin.saveSettings();
                    this.display();
                })
        );

        heading(i18n.sectionDeleteOptions);
        const deletion = new Setting(containerEl)
            .setName(i18n.settingDeleteOption)
            .setDesc(i18n.settingDeleteOptionDesc)
            .addDropdown((c) => {
                for (const option of ['obsidian', 'system', 'follow', 'permanent'] as const) {
                    c.addOption(option, deleteOptionLabel(option));
                }
                c.setValue(settings.deleteOption).onChange(async (value) => {
                    settings.deleteOption = value as DeleteOption;
                    await plugin.saveSettings();
                    this.display();
                });
            });
        if (settings.deleteOption === 'permanent') {
            deletion.descEl.createDiv({ cls: 'cuae-warning', text: i18n.warnPermanentSetting });
        }
        toggle(i18n.settingConfirmDelete, i18n.settingConfirmDeleteDesc, 'confirmDelete');
        toggle(i18n.settingAutoSelect, i18n.settingAutoSelectDesc, 'autoSelect');

        heading(i18n.sectionTrashCleanup);
        toggle(i18n.settingTrashCleanupEnabled, i18n.settingTrashCleanupEnabledDesc, 'trashCleanupEnabled', () => {
            // 日数の起点となる記録を、有効にした時点で始める
            void plugin.observeTrash();
        });
        new Setting(containerEl)
            .setName(i18n.settingTrashCleanupDays)
            .setDesc(i18n.settingTrashCleanupDaysDesc)
            .addText((c) => {
                c.inputEl.type = 'number';
                c.inputEl.min = '1';
                c.setValue(String(settings.trashCleanupDays)).onChange(async (value) => {
                    const days = Number(value);
                    const valid = Number.isInteger(days) && days > 0;
                    c.inputEl.toggleClass('cuae-invalid', !valid);
                    if (!valid) return;
                    settings.trashCleanupDays = days;
                    await plugin.saveSettings();
                });
            });

        heading(i18n.sectionOthers);
        toggle(i18n.settingShowLogs, i18n.settingShowLogsDesc, 'showLogs');
        toggle(i18n.settingRibbonIcon, i18n.settingRibbonIconDesc, 'ribbonIcon', () => plugin.refreshRibbonIcon());
    }
}

/** 存在しないフォルダの指定を返す。 */
export function findMissingFolders(app: App, folders: string[]): string[] {
    return folders.filter((f) => f !== '' && !app.vault.getFolderByPath(normalizePath(f)));
}
