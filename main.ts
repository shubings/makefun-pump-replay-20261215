// Pump.fun 6h free paper replay entry point. The grader runs
// `node main.ts` and speaks agent-fun/replay/v2 over stdin/stdout via
// the vendored kit shim; strategy.ts holds the trading logic.
// Paper money only: no wallet, no real orders, no real funds.

import { runBot } from './vendor/makefun-bot.ts';
import { makeBot } from './strategy.ts';

await runBot(makeBot());
