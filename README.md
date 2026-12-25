# Bleed

Bleed shows what is using space on your Mac and which processes are writing to your SSD.
It draws a treemap: a map of rectangles where each rectangle is a file or folder, sized by the space it takes.
The map is drawn on the GPU with Metal and updates while Bleed watches disk writes in real time.

Bleed is read-only. It never deletes or changes your files.

![Bleed storage treemap](docs/screenshot.png)

## Install

1. Download `Bleed-0.1.0-macos-arm64.dmg` from [Releases](https://github.com/SphericalKat/bleed/releases).
2. Open the disk image and drag `Bleed` to `Applications`.
3. Open `Bleed` from `Applications`.

Bleed runs on Apple silicon with macOS 15 or later.
The app is ad-hoc signed and not notarized.
If macOS blocks the first launch, open System Settings, go to Privacy & Security, and choose "Open Anyway" for Bleed.

To install the command-line tool as well, run the packaging script with `--install` as shown below.
It links `~/.local/bin/bleed` to the binary inside `/Applications/Bleed.app`.
Keep `~/.local/bin` on your `PATH` to run `bleed` by name.

## Use

Run `bleed` with no arguments to open the window for the current folder, or pass a folder path:

```sh
bleed ~/Downloads
```

### Scan storage

```sh
bleed scan
bleed scan ~/Downloads --top 5
bleed scan --json
```

`scan` prints the total size, a summary by category, and the largest files.
`--top N` sets how many files to list.
`--json` prints machine-readable output.

### Watch SSD writes

```sh
bleed writes --once
bleed writes --interval 2 --alert-gb 5
bleed writes --json
```

`writes` shows the write rate for each process and the total written today.
`--once` takes one sample and exits.
`--interval SEC` sets the time between samples, from 1 to 86400 seconds.
`--alert-gb F` sets the daily write threshold per app. The default is 5 GB.

Run `bleed --help` for the full option list.

## Build and package

You need macOS 15 or later on Apple silicon, the Blood compiler `0.0.22`, and the Xcode command-line tools.
The packaging script uses `codesign`, `iconutil`, `hdiutil`, and `ditto` from the command-line tools.

Check, test, and lint the code:

```sh
export PATH="$HOME/.blood/bin:$PATH"
blood check
blood test
blood lint bleed
```

Build the app, disk image, ZIP, and checksums:

```sh
./scripts/package-macos.sh 0.1.0 --install
```

This writes `dist/Bleed.app` and the `Bleed-<version>-macos-arm64` DMG, ZIP, and `.sha256` files.
With `--install`, it also copies the app to `/Applications/Bleed.app` and links `~/.local/bin/bleed`.
Leave out `--install` to only build the artifacts.

The app icon is drawn by `scripts/gen-icon.py` with the Python standard library.
You do not need to install any extra packages to build the icon or the app.

## Repository layout

- `main.blood` — command-line entry point and argument parsing
- `app.blood` — desktop window, state, and drawing
- `scanner.blood` — folder scanner and storage categories
- `treemap.blood` — treemap layout and GPU triangles
- `io_monitor.blood` — per-process write sampling and alerts
- `history.blood` — daily write totals
- `scripts/` — icon generation and macOS packaging
- `tear/` — Tear prototype sources kept for reference

## License

MIT. See [LICENSE](LICENSE).
