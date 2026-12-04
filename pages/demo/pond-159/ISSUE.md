[![alitto/pond #159: a subpool drops a task, StopAndWait never returns](https://exhumo.github.io/exhumo/demo/pond-159/preview.png)](https://exhumo.github.io/exhumo/demo/pond-159/)

**Clickable bug report** (Exhumo capsule): **[watch this crash happen in your browser](https://exhumo.github.io/exhumo/demo/pond-159/)**

The link replays the exact run below in the browser (Chrome or Edge 137+, nothing to install) and checks that it is the same execution, bit for bit.

| | |
|---|---|
| failure | `FAIL` |
| seed | 4 (exhumo-clock-1, chaos 0.05, jump 4) |
| output hash | `278369f38cc1` |
| image | sha256:`2e9c72b27008` |

Run it yourself (Node.js 24 and exhumo):
```sh
curl -LO https://exhumo.github.io/exhumo/demo/pond-159/exhumo.capsule
exhumo capsule verify exhumo.capsule   # re-executes the run, checks the hash
exhumo capsule unpack exhumo.capsule   # the image back, with its replay command
```
