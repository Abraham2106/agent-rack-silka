---
role: implementer
scope: src/silka/tasks/
---
# Windows worktrees and node_modules

- Before removing a worktree, detach its `node_modules` junction non-recursively. Never remove a junction recursively: that could delete the main checkout's dependencies.
- Confirm that the main checkout's `node_modules` remains intact.
- To create the junction in PowerShell, use `New-Item -ItemType Junction -Path node_modules -Target "<path to the main checkout's node_modules>"`.
