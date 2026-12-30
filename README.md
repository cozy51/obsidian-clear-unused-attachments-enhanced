# 未使用添付ファイル整理（Clear Unused Attachments Enhanced）

どのノートからも参照されていない添付ファイルを検索し、内容を確認してから削除する Obsidian プラグインです。画面はすべて日本語で、誤って必要なファイルを削除しないことを最優先にしています。

[Clear Unused Attachments](https://github.com/yanqingwang/Clean_unused_attachments_selectable)（Yanqing Wang 氏）から派生した独立プラグインです。ID が異なるため、元のプラグインと同時に導入できます。

## 主な機能

- 未使用添付ファイルの検索（フォルダと拡張子を指定可能）
- 一覧での個別選択、名前検索、絞り込み、並べ替え
- 件数と、削減できる容量の集計
- 削除前のプレビュー
- ゴミ箱への移動、または完全削除
- `.trash` フォルダにある期限切れファイルの整理

## インストール

Obsidian 1.7.2 以降が必要です。

### BRAT を使う（自動更新に対応）

1. コミュニティプラグインの [BRAT](https://github.com/TfTHacker/obsidian42-brat)（1.1.0 以降）を導入します。
2. コマンドパレットで「BRAT: Plugins: Add a beta plugin for testing」を実行します。
3. `cozy51/obsidian-clear-unused-attachments-enhanced` を入力し、バージョンに「Latest version」を選んで追加します。

新しいバージョンは、BRAT の更新確認で取り込まれます。手動で入れた場合も、同じ手順で BRAT の管理に切り替えられます。設定は引き継がれます。

### 手動で入れる

1. [Releases](https://github.com/cozy51/obsidian-clear-unused-attachments-enhanced/releases) から `main.js`、`manifest.json`、`styles.css` をダウンロードします。
2. Vault の `.obsidian/plugins/clear-unused-attachments-enhanced/` フォルダを作成し、3 つのファイルを入れます。
3. Obsidian を再起動し、「設定」→「コミュニティプラグイン」で **Clear Unused Attachments Enhanced** を有効にします。

## 使い方

1. コマンドパレットで「未使用添付ファイルを検索」を実行します。
2. 検索対象フォルダと拡張子を指定し、「検索開始」を押します。空欄のままなら Vault 全体を検索します。
3. 一覧で内容を確認し、削除するファイルを選択します。
4. 「選択した ○ 件を削除」を押し、確認画面で実行します。

検索しただけでファイルが削除されることはありません。初めて使うときは、Vault のバックアップを取ることをおすすめします。

| コマンド | 内容 |
|---|---|
| 未使用添付ファイルを検索 | 設定した範囲を初期値として検索します |
| 未使用の画像を検索 | 画像の拡張子を指定した状態で検索画面を開きます |
| 前回の検索結果を表示 | 閉じた検索結果を、選択状態を保って再表示します |
| ゴミ箱（.trash）の期限切れファイルを整理 | 保管日数を過ぎたファイルを、確認のうえ完全削除します |

### プレビュー

| 種類 | 開き方 |
|---|---|
| 画像 | その場で表示 |
| PDF など Obsidian が対応する形式 | Obsidian の標準ビューアー（デスクトップ版は別ウィンドウ） |
| その他 | 既定の外部アプリ |

モバイル版では一覧を閉じてファイルを開きます。「前回の検索結果を表示」で一覧に戻れます。

## 誤削除を防ぐしくみ

- 検索結果は自動選択しません。
- 削除の直前と、削除中に Vault が変更されたときに、参照状況を再確認します。新しい参照が見つかったファイルは除外します。
- 検索後に内容や場所が変わったファイルは削除しません。
- 参照元のファイルを読み込めなかった場合は、削除できないようにします。
- 実体が Vault の外にあるファイル（シンボリックリンク）は削除しません。
- 完全削除では、専用の警告と同意のチェックが必ず必要です。Obsidian 側の設定で完全削除になる場合も同じです。
- 処理後に、成功、除外、失敗の件数と理由を表示します。

## 参照の検出範囲

| 参照元 | 対応する記述 |
|---|---|
| ノート | `[[a.png]]`、`![[a.png\|300]]`、`[資料](a.pdf)`、`![](a.png)`、参照形式のリンク |
| プロパティ（YAML） | リンク、パスの文字列、リスト、入れ子 |
| Bases（`.base`） | 値と数式の中のパス |
| Canvas（`.canvas`） | ファイル、テキスト内のリンク、グループの背景 |
| HTML | `src`、`href`、`poster`、`srcset` など（ノート内の HTML を含む） |
| CSS | `url()`、`@import`（ノート内の `style` と CSS スニペットを含む） |

URL エンコード、相対パス、Vault ルート基準のパス、日本語や空白を含む名前に対応しています。保存前の編集内容も確認します。

### 判定の保留

参照と確定できなくても、次のファイルは「判定を保留したファイル」として理由とともに表示し、削除対象に含めません。

- ノート、スクリプト、JSON、ブックマークなどに名前が書かれているファイル（リンク切れを含む）
- Bases の数式で組み立てられる可能性があるファイル
- 拡張子がないファイル、実体が Vault の外にあるファイル

### 検出できない参照

次の参照は検出できません。該当するフォルダは「除外フォルダ」に指定してください。

- DataviewJS や Templater などのスクリプトが、実行時に組み立てるファイル名
- 他のプラグインの設定（`data.json`）やテーマだけに書かれたファイル名
- PDF や Office 文書など、テキストではないファイルの中の参照
- 種類が不明で、5 MB を超えるファイルの中の参照
- 別の Vault や外部アプリからの参照

## 設定

| 設定 | 初期値 |
|---|---|
| 表示言語 | 日本語 |
| 検索対象フォルダ、対象の拡張子 | 空欄（すべて） |
| 除外フォルダ | 空欄 |
| サブフォルダも除外 | 有効 |
| 除外する拡張子 | `html, htm, css, js, mjs, cjs, ts, json, yaml, yml, excalidraw` |
| 削除方法 | Obsidian のゴミ箱（`.trash` フォルダ） |
| 削除前に確認 | 有効 |
| 検索結果を自動選択 | 無効 |
| 削除後にゴミ箱を整理 | 無効 |
| 保管日数 | 60 日 |
| 処理結果を表示 | 有効 |
| リボンにアイコンを表示 | 無効 |

ノート（`md`）、Canvas、Bases は、設定にかかわらず削除対象になりません。

保管日数は、本プラグインが `.trash` 内のファイルを最初に確認した日から数えます。ファイルの更新日時はゴミ箱へ移動しても変わらず、古いファイルがすぐに期限切れになってしまうためです。

## 開発

```bash
npm ci
```

```bash
npm test
```

```bash
npm run build
```

テストはメモリ上の模擬 Vault を使い、実際のファイルは操作しません。

### リリース

1. `CHANGELOG.md` に新しい番号の項目を追加します。
2. `npm version <番号> --no-git-tag-version` で番号を更新し、`npm run build` で `main.js` を更新します。
3. 変更を `main` に反映します。

`main` の `manifest.json` が未リリースの番号になると、GitHub Actions がテストとビルドを行い、番号と同じ名前のタグ（例：`1.0.0`、`v` は付けない）とリリースを作成します。リリースには `main.js`、`manifest.json`、`styles.css` を添付し、説明には `CHANGELOG.md` の内容を入れます。BRAT はこのリリースから更新を取得します。番号を変えない変更ではリリースされません。

GitHub の画面でリリースを公開した場合や、タグを push した場合も、同じファイルを添付します。

## ライセンスと謝辞

[MIT License](LICENSE)

- 派生元：[Clear Unused Attachments](https://github.com/yanqingwang/Clean_unused_attachments_selectable)（Yanqing Wang 氏、MIT License）
- 派生元のもとになったプラグイン：[Clear Unused Images](https://github.com/ozntel/oz-clear-unused-images-obsidian)（ozntel 氏）
- 参照検出の考え方の参考：[clear-unused-assets](https://github.com/Quincy-Leo/obsidian-clear-unused-assets)（QuincyLeo 氏、MIT License）。コードは使用していません。
