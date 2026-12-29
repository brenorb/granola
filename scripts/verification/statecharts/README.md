# Draw the Granola models

Run from the repository root with Node 24, Java 17 and the official
[TLC 1.7.4 distribution](https://github.com/tlaplus/tlaplus/releases/tag/v1.7.4).
Set `JAVA` to the Java executable, `TLA2TOOLS` to the absolute jar path and
`PSTACK_STATECHART` to pstack's `skills/statechart/scripts/statechart.ts`.

```sh
node scripts/verification/statecharts/generate.mjs
```

The command prints a fresh temporary workspace. Each model gets a TLC report,
Mermaid diagram and raw TLC output under `charts/`. A failing rule stops
generation. Review its shortest trace and replay the steps against the code.

For Browser, Orders, Settlement and Transport the complete state graph exceeds
pstack's 500-state drawing budget. The `-full` folders contain checks of the
original configurations. To draw the focused diagrams, the generator imports
the same models and selects existing actions while preserving the invariants.
Only the full checks count toward coverage. Inspect each configuration for
deadlock settings. A chart may merge equivalent states or omit steps that
leave the displayed label unchanged.

Use a model's adjacent view when available. The remaining views live here.
Colors describe the visible phase. Only TLC's report determines whether a
rule holds. The archived retry trace in `history/` predates the correction
and stays separate from the current results.
