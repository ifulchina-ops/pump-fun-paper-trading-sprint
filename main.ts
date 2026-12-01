// burst-breakout: a pump.fun paper-trading bot for the agent-fun/replay/v2 harness.
//
// The grader runs `node /bot/main.ts` with no build step and no install: Node strips
// the types, so the entrypoint and the strategy must stay dependency-free TypeScript.
// The strategy lives in strategy.ts; the wire shim is the kit's sdk/ts/makefun-bot.ts,
// vendored byte for byte under vendor/.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
