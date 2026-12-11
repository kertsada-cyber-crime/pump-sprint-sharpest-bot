// Pump.fun 6h Paper Sprint entry: flow-acceleration bot (see strategy.ts).
// The grader runs `node /bot/main.ts`; the protocol shim is the kit SDK vendored
// byte for byte in vendor/makefun-bot.ts. Hello opens the run, batches carry
// slots of curve events, and replies carry the orders decided on each slot.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

// Parameters were chosen on the kit dev window in flat regions, checked per
// 6-hour quarter so the bot is not tuned to one slice of coins.
await runBot(createStrategy(DEFAULT_PARAMS));
