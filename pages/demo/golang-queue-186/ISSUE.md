**Bug report with a replayable capsule** (Exhumo): the folder `gqshare` holds the capsule (`exhumo.capsule`) and a viewer that replays this run in the browser.

Attach the folder (or the capsule file), or host it (GitHub Pages, a bucket) for a link. To try it locally: `cd gqshare && python3 -m http.server`, then open http://localhost:8000/.

| | |
|---|---|
| failure | `FAIL` |
| seed | 11 (explore, chaos 0, jump 4, --pp p=0.1,qmax=5000) |
| output hash | `1d8e9768c08f` |
| image | sha256:`25d2d9bb0a55` |

Run it yourself (Node.js 24 and exhumo):
```sh
exhumo capsule verify exhumo.capsule   # re-executes the run, checks the hash
exhumo capsule unpack exhumo.capsule   # the image back, with its replay command
```
