# Feature-flag bridge startup measurement (flags-startup.mjs)

- Generated: 2026-12-10T17:50:28.205Z | win32/x64 | node v24.22.3
- Method: spawn silka delegation-mcp (temp SILKA_CONFIG_DIR/DATA, temp connector+agent-rack.json, no hub started; stdio initialize + tools/list; RSS = child WorkingSet64 sampled after tools/list on win32, else N/D)
- Committed context: hub startup baseline-8ce52a4 median 2424.83 ms; bridge (minimal shape) 729.87 ms. No thresholds applied.

| Configuration | Startup median (ms) | n | Min | Max | Spread | Warmup discarded (ms) | RSS median (MiB) | Tools listed |
|---|---|---|---|---|---|---|---|---|
| minimal | 761.76 | 5 | 735.26 | 809.37 | 74.1 | 754.07 | 71.91 | 6 |
| persistent-off | 747.41 | 5 | 714.08 | 770.73 | 56.64 | 811.58 | 74.8 | 36 |
| persistent-on | 759.94 | 5 | 728.44 | 764.36 | 35.91 | 737.28 | 75.08 | 57 |

Errors: none
