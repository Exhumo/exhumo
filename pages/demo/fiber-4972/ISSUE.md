[![gofiber/fiber #4972: Shutdown during startup returns nil, the app keeps serving](https://exhumo.github.io/exhumo/demo/fiber-4972/preview.png)](https://exhumo.github.io/exhumo/demo/fiber-4972/)

**Clickable bug report** (Exhumo capsule): **[watch this crash happen in your browser](https://exhumo.github.io/exhumo/demo/fiber-4972/)**

The link replays the exact run below in the browser (Chrome or Edge 137+, nothing to install) and checks that it is the same execution, bit for bit.

| | |
|---|---|
| failure | `FAIL` |
| seed | 3 (exhumo-clock-1, chaos 0.05, jump 4) |
| output hash | `9991ec09df8b` |
| image | sha256:`4f41533803bd` |

Run it yourself (Node.js 24 and exhumo):
```sh
curl -LO https://exhumo.github.io/exhumo/demo/fiber-4972/exhumo.capsule
exhumo capsule verify exhumo.capsule   # re-executes the run, checks the hash
exhumo capsule unpack exhumo.capsule   # the image back, with its replay command
```
