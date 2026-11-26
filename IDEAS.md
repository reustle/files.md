# Ideas

## Editors for more file types

Keep the ordinary-files model and give each format an appropriate editor in
the existing file browser. Currently, editable notes and note synchronization
support Markdown; the app also recognizes media files.

| Format | Proposed editor |
| --- | --- |
| Markdown | Current note editor |
| TXT, JSON, YAML | Text editor, with syntax highlighting and validation where appropriate |
| CSV, TSV | Editable grid with sorting, filtering, copy/paste, and row/column operations |
| SQLite | Tables as editable grids, with table tabs, typed columns, relationships, and saved views |

Use a filename field separate from file contents across editors. Markdown can
retain its current title appearance; other formats should not receive a
synthetic Markdown header.

### References and product direction

- [VS Code custom editors](https://code.visualstudio.com/api/extension-guides/custom-editors)
  demonstrate specialized visual editors over ordinary files.
- [Obsidian Bases](https://obsidian.md/help/bases) provides editable views of
  files and their properties, with the underlying data in Markdown notes.
  This is useful for organizing notes; standalone tabular data need not make
  every record a note.
- [Grist documents](https://github.com/gristlabs/grist-core/blob/main/documentation/database.md)
  are SQLite databases. Its spreadsheet-style interface and
  [calculated columns](https://support.getgrist.com/formulas/) are a useful
  reference for a portable database with a friendly editing experience.

Distinguish two possible goals:

- Trackers, inventories, contacts, and expenses fit a database grid with typed
  records, filters, relationships, and calculated columns.
- A freeform Google Sheets-style workbook requires arbitrary cells, formulas
  such as `=SUM(A1:A10)`, multiple sheets, formatting, and charts. SQLite could
  store it, but a spreadsheet calculation engine and workbook model would
  still be needed.

### Suggested sequence

1. Support basic text/JSON editing and CSV/TSV grids. Extend saving, backups,
   and synchronization along with the UI.
2. Reuse the grid interface for SQLite when richer types, relationships, and
   saved views become useful. Keep CSV import/export for interoperability.
3. Consider a full workbook format and formula engine separately if freeform
   spreadsheet workflows justify them. CSV alone cannot preserve workbook
   formulas, formatting, and multiple sheets faithfully.

For SQLite, have the local server perform database operations and create
consistent snapshots. Do not send live databases through the whole-text-file
sync path: committed data can reside in a separate journal. Use SQLite-aware
backup and synchronization mechanisms; see the
[SQLite backup API](https://www.sqlite.org/backup.html). Browser-only folder
editing would need a separate database access design.

This is a future direction, not a change to the current Markdown-only editor.
