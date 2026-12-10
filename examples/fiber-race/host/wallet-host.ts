import * as Effect from "effect/Effect";
import { host } from "@anomaly/tear/host";
import { EffectHostScheduler } from "@anomaly/tear/host/effect";
import { type Bugs, NO_BUGS, Wallet, type WalletAction, type WalletObs } from "./wallet.ts";

/** The wallet's state at rest, as the test reports it for recordings and the viewer. */
export interface WalletSnapshot {
  balance: number;
  deposited: number;
  held: number;
  frozen: boolean;
}

/**
 * The wallet for one trial. With schedule control (the default), its fibers run on an
 * `EffectHostScheduler` that follows the schedule tear sends and reports the decisions it made;
 * without it (`TEAR_FIBER_RACE_SCHED=none`), they run on Effect's own scheduler and the host's
 * replies carry no decisions.
 */
export class WalletApp {
  readonly wallet: Wallet;
  readonly sched: EffectHostScheduler | undefined;

  constructor(bugs: Bugs, control: boolean) {
    this.wallet = new Wallet(bugs);
    this.sched = control ? new EffectHostScheduler() : undefined;
  }

  act(action: WalletAction): Promise<WalletObs> {
    const effect = this.wallet.run(action);
    return this.sched ? this.sched.run(effect) : Effect.runPromise(effect);
  }

  observe(): WalletSnapshot {
    const { balance, deposited, held, frozen } = this.wallet;
    return { balance, deposited, held, frozen };
  }
}

/** The bugs a trial plants; without a name (or with `both`), both are planted. */
export function bugs(name: string | undefined): Bugs {
  switch (name) {
    case undefined:
      return NO_BUGS;
    case "lost-update":
      return { lostUpdate: true, doubleHold: false };
    case "double-hold":
      return { lostUpdate: false, doubleHold: true };
    default:
      return { lostUpdate: true, doubleHold: true };
  }
}

/** Whether tear steers the wallet's fibers (the default); `TEAR_FIBER_RACE_SCHED=none` leaves them to Effect. */
export function controlFromEnv(env: Record<string, string | undefined>): boolean {
  return env.TEAR_FIBER_RACE_SCHED !== "none";
}

/**
 * The wallet as a local host: tear opens it, schedules its fibers each step, receives each
 * action's reply and observes it at quiet, all in the test's own process.
 */
export const walletHost = host<WalletApp, WalletAction, WalletObs, WalletSnapshot>({
  open: (ctx) => new WalletApp(bugs(ctx.bug), controlFromEnv(process.env)),
  act: (app, action) => app.act(action),
  observe: (app) => app.observe(),
  scheduler: (app) => app.sched,
});
