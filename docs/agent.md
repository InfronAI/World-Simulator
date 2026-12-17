# Local agent protocol

The CLI loads a scene into memory. Use Node.js 22.18 or later after `npm ci`. No web server is required. Use `--scene` with demo, rescan, video, a scene ZIP or a local scene ID. With no scene argument the agent uses Sunroom.

```sh
npm run --silent agent -- --floor
npm run --silent agent -- --plan "go to Coffee table, go to window sofa, return to start"
npm run --silent agent -- --stdio
```

In standard input mode, send one JSON object per line. Each response echoes the optional request ID. State persists until the process exits. This sequence starts a route and advances the simulation explicitly.

```jsonl
{"id":1,"action":"observe"}
{"id":2,"action":"find","query":"window sofa"}
{"id":3,"action":"navigate","query":"go to Coffee table, go to window sofa, return to start"}
{"id":4,"action":"step","ticks":60}
{"id":5,"action":"pause"}
{"id":6,"action":"resume"}
{"id":7,"action":"step","ticks":1200}
```

Use **plan** to inspect a route without moving, **navigate** to start it or **go** to execute it synchronously. One tick advances simulation time by 1/60 second. The parser recognizes names, aliases, zone prefixes and spatial phrases such as “nearest chair” and “TV stand near TV”. Separate stops with commas or “then”. Commands are limited to eight stops, 100 characters per stop and 400 characters overall.

## Recovery

If a stop is ambiguous, inspect its choices. Repeat the original query with a decisions object mapping the one-based stop number to a returned object ID. To omit a skippable stop, use null. The remaining route must include a destination. A return leg cannot be replaced or skipped.

```jsonl
{"action":"plan","query":"Coffee table, sofa, return to start"}
{"action":"navigate","query":"Coffee table, Fridge, return to start","decisions":{"2":null}}
{"action":"step","ticks":8}
{"action":"drive","direction":"left","ticks":8}
{"action":"recover"}
{"action":"step","ticks":1000}
```

Check skipped stops before counting an arrival as success. For a disconnected floor, inspect the regions with --floor. Select a different starting region with --region only when the experiment calls for it.

## Doorway exercise

```sh
mkdir -p .cache
node tools/evaluate_join.mjs --write .cache/rooms.zip
npm run --silent agent -- --scene .cache/rooms.zip --go "go to Living room Two-seat sofa, go to Dining area Dining table, return to start"
```

See [mission handling](../src/mission.ts) and [agent actions](../src/agent.ts) for response fields and supported decisions.
