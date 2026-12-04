# Source code of the GPL engine shipped with Exhumo

This copy of Exhumo contains `unkernel.wasm` (sha256
`041e9575851adc93bd7f3b99a7e5fb00cc94db88326bff521371262de22270e9`), unmodified, from unkernel
0.3.0-261129-61519ce (https://github.com/pithings/unkernel, commit `61519ce4e5ce3a34fe06d72844a40dbe188673da`).
It contains Linux 7.3.4 with unkernel's patches (GPL-2.0-only), the kwemu emulator (GPL-2.0-or-later) and BusyBox
1.37.0 (GPL-2.0-only). You may copy, modify and redistribute these components under the GNU General Public License
version 2; its text is in `LICENSE` next to this file (or in the unkernel package directory).

## Corresponding source

- What it is: `SOURCES.md` lists every part of `unkernel.wasm`, its licence, and where its source is in the
  corresponding-source archive `unkernel-0.3.0-261129-61519ce-corresponding-source.tar`.
- Its exact content: sha256 in `corresponding-source.sha256`; every file of it in `corresponding-source.SHA256SUMS`.
- How it is made: `assemble-corresponding-source.sh` (in Exhumo's `engine/gpl/`, with `engine/gpl/rebuild/`)
  rebuilds that archive byte for byte from pinned, hash-checked upstream sources.
- How to get it: `SOURCE-DOWNLOAD.txt` next to this file gives the download address. The archive is published as a
  release asset next to every Exhumo release that ships this binary
  (https://github.com/Exhumo/exhumo/releases), or it is shipped next to this file where the distribution includes it
  (self-hosted and offline bundles).

## What Exhumo changed

Nothing in `unkernel.wasm`. Exhumo's patches (`engine/patches/` in Exhumo's source; the series is listed in
`engine/fork.json`) change three files of unkernel's MIT-licensed JavaScript SDK (`dist/_chunks/core.mjs`,
`dist/_chunks/node.mjs`, `dist/web.mjs`) and remove the GL and Vulkan renderers (`virgl.wasm`, `kwvk-naga.wasm`),
which Exhumo does not use and does not ship.

For `--smp` runs, Exhumo rewrites the SMP kernel contained in `unkernel.wasm` in memory on the machine that runs it
(`engine/smp/wasmrw.mjs`; the result may be cached in a temporary directory there). That rewritten module is not part
of any Exhumo distribution.
