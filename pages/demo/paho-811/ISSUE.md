[![paho.mqtt.golang #811: a second Disconnect leaks a goroutine on a nil channel](https://exhumo.github.io/exhumo/demo/paho-811/preview.png)](https://exhumo.github.io/exhumo/demo/paho-811/)

**Clickable bug report** (Exhumo capsule): **[watch this crash happen in your browser](https://exhumo.github.io/exhumo/demo/paho-811/)**

The link replays the exact run below in the browser (Chrome or Edge 137+, nothing to install) and checks that it is the same execution, bit for bit.

| | |
|---|---|
| failure | `FAIL` |
| seed | 203 (exhumo-clock-1, chaos 0.05, jump 4) |
| output hash | `cb6ba01caaae` |
| image | sha256:`40cd5d6f810d` |

Run it yourself (Node.js 24 and exhumo):
```sh
curl -LO https://exhumo.github.io/exhumo/demo/paho-811/exhumo.capsule
exhumo capsule verify exhumo.capsule   # re-executes the run, checks the hash
exhumo capsule unpack exhumo.capsule   # the image back, with its replay command
```
