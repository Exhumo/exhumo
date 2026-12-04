[![grpc-go #6854: panic: send on closed channel after GracefulStop](https://exhumo.github.io/exhumo/demo/grpc-go-6854/preview.png)](https://exhumo.github.io/exhumo/demo/grpc-go-6854/)

**Clickable bug report** (Exhumo capsule): **[watch this crash happen in your browser](https://exhumo.github.io/exhumo/demo/grpc-go-6854/)**

The link replays the exact run below in the browser (Chrome or Edge 137+, nothing to install) and checks that it is the same execution, bit for bit.

| | |
|---|---|
| failure | `panic: send on closed channel` |
| seed | 138 (exhumo-clock-1, chaos 0.05, jump 4) |
| output hash | `860a2ea8aa97` |
| image | sha256:`80f16b32ca7b` |

Run it yourself (Node.js 24 and exhumo):
```sh
exhumo gallery replay grpc-go-6854
```
