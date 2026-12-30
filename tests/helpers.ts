import type { App } from 'obsidian';
import { ReferenceScanner, ScanResult, ScanScope } from '../src/references';
import { FakeApp } from './obsidian-mock';

export const SCOPE: ScanScope = {
    folders: [],
    fileTypes: [],
    excludedFolders: [],
    excludeSubfolders: true,
    excludedFileTypes: ['md', 'canvas', 'base', 'css', 'html'],
};

export const asApp = (app: FakeApp) => app as unknown as App;
export function createScanner(app: FakeApp): ReferenceScanner {
    const scanner = new ReferenceScanner(asApp(app), () => app.revision);
    app.isOwnDeletion = (path) => scanner.isOwnDeletion(path);
    return scanner;
}

export async function scan(files: Record<string, string>, scope: Partial<ScanScope> = {}): Promise<ScanResult> {
    const app = new FakeApp(files);
    return createScanner(app).scan({ ...SCOPE, ...scope }, { signal: new AbortController().signal });
}

export const unused = (result: ScanResult) => result.unused.map((i) => i.path).sort();
export const held = (result: ScanResult) => result.held.map((h) => h.item.path).sort();
