# Feature-flag bridge startup measurement (flags-startup.mjs)

- Generated: 2026-12-10T17:49:47.950Z | win32/x64 | node v24.22.3
- Method: spawn silka delegation-mcp (temp SILKA_CONFIG_DIR/DATA, temp connector+agent-rack.json, no hub started; stdio initialize + tools/list; RSS = child WorkingSet64 sampled after tools/list on win32, else N/D)
- Committed context: hub startup baseline-8ce52a4 median 2424.83 ms; bridge (minimal shape) 729.87 ms. No thresholds applied.

| Configuration | Startup median (ms) | n | Min | Max | Spread | Warmup discarded (ms) | RSS median (MiB) | Tools listed |
|---|---|---|---|---|---|---|---|---|
| minimal | 760.21 | 5 | 721.76 | 970.8 | 249.04 | 750.49 | 71.63 | 6 |
| persistent-off | 804.57 | 5 | 716.43 | 821.64 | 105.21 | 881.78 | 74.71 | 36 |
| persistent-on | 795.92 | 5 | 762.14 | 814.38 | 52.24 | 830.8 | 75.3 | 57 |

Errors: none
