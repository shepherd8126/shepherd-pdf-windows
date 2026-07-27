# Shepherd PDF | PDF Reader - Windows

A fast, offline reader for PDF files. This is the native Windows build (C# WinForms host +
WebView2). The macOS build lives at
[shepherd-pdf-mac](https://github.com/shepherd8126/shepherd-pdf-mac); downloads are on
[shepherd-pdf-releases](https://github.com/shepherd8126/shepherd-pdf-releases/releases/latest).

It is the sibling of [Shepherd Markdown](https://github.com/shepherd8126/shepherd-md-windows) and
shares its interface - tabs, tab groups, a starred library, history, saved sessions, themes and a
docked side panel - pointed at PDFs instead of Markdown.

## What it is

- A tiny native `.exe` that hosts the UI in WebView2 and serves it from an in-process,
  zero-dependency HTTP server bound to `127.0.0.1`. No Node, no external runtime beyond the
  WebView2 runtime that ships with Windows.
- PDF rendering by [PDF.js](https://mozilla.github.io/pdf.js/), bundled for full offline use.

## How the rendering works

Pages are laid out as correctly-sized placeholders up front, so the scrollbar is stable the moment
a document opens. Pages then rasterise as they approach the viewport and are released once they
drift far away, which keeps a 1,000-page book as responsive as a one-pager and bounds memory use.

Two transparent layers sit over each canvas: a text layer (selection, copy and find highlighting)
and a link layer built from the PDF's own annotations, giving clickable internal and external
links. The file itself is served over a range-capable endpoint so large documents stream.

## Features

- Smooth reading of very large PDFs; page jump, fit-width / fit-page and zoom
- Bookmarks (outline) panel docked on the right, with a page list fallback
- Find in document - including non-Latin scripts - plus find PDFs by filename
- Tabs and tab groups, starred library, history, saved sessions
- 5 themes plus Auto, and a "dim pages" mode for night reading
- Save a copy, export all text, save/copy any page as a PNG
- Password-protected PDFs are prompted for

## Build

Requires only the in-box .NET Framework compiler (no .NET SDK) and the WebView2 SDK DLLs (already
in the repo root).

```powershell
./bin/build-exe.ps1        # compile the exe
./bin/build-installer.ps1  # build the installer (needs Inno Setup 6)
./bin/make-icon.ps1        # regenerate the icon set
```

## Layout

- `native/` - `Program.cs` (WebView2 host, custom window frame, update check) and `Server.cs`
  (in-process loopback HTTP server, read-only file API, HTTP range support).
- `public/` - the web UI (`index.html`, `app.js`, `app.css`, `update-banner.js`).
- `lib/` - the bundled PDF.js engine and worker.
- `installer/` - the Inno Setup script. `bin/` - build, icon and file-association scripts.

## License

MIT - see [LICENSE](LICENSE). Bundled PDF.js is Apache-2.0 (`lib/pdfjs-LICENSE`).
