import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import type {
  ServerProviderUsageLimits,
  UsageLimitSourceSnapshot,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";

import { ServerConfig } from "../config.ts";

const Readings = Schema.Record(
  Schema.String,
  Schema.Struct({ day: Schema.String, usedPercent: Schema.Number }),
);
type Readings = typeof Readings.Type;

/** The server machine's calendar day, so "today" follows its clock and time zone. */
export const localDay = (millis: number) =>
  DateTime.formatIsoDate(DateTime.setZone(DateTime.makeUnsafe(millis), DateTime.zoneMakeLocal()));

/**
 * Stamps each window with how much of it was used at its first reading today.
 * A lower reading than that means the limit reset, so the day starts over from it.
 */
export function stampLimits(
  readings: Readings,
  scope: ReadonlyArray<string | null>,
  limits: ServerProviderUsageLimits,
  day: string,
): { readonly limits: ServerProviderUsageLimits; readonly readings: Readings } {
  let next = readings;
  const windows = limits.windows.map((window) => {
    const key = JSON.stringify([...scope, window.id]);
    const saved = next[key];
    const start =
      saved !== undefined && saved.day === day && saved.usedPercent <= window.usedPercent
        ? saved.usedPercent
        : window.usedPercent;
    if (saved?.day !== day || saved.usedPercent !== start) {
      next = { ...next, [key]: { day, usedPercent: start } };
    }
    return { ...window, usedPercentAtDayStart: start };
  });
  return { limits: { ...limits, windows }, readings: next };
}

function dropOtherDays(readings: Readings, day: string): Readings {
  const stale = Object.values(readings).some((reading) => reading.day !== day);
  return stale
    ? Object.fromEntries(Object.entries(readings).filter(([, reading]) => reading.day === day))
    : readings;
}

interface LimitDayStartService {
  readonly stampProviders: (
    providers: ReadonlyArray<ServerProvider>,
  ) => Effect.Effect<ReadonlyArray<ServerProvider>>;
  readonly stampSources: (
    sources: ReadonlyArray<UsageLimitSourceSnapshot>,
  ) => Effect.Effect<ReadonlyArray<UsageLimitSourceSnapshot>>;
}

export class LimitDayStart extends Context.Reference<LimitDayStartService>(
  "t3/usage/LimitDayStart",
  { defaultValue: () => ({ stampProviders: Effect.succeed, stampSources: Effect.succeed }) },
) {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const filePath = path.join(config.providerStatusCacheDir, "limit-day-start.json");
  // A missing or unreadable file only means today's start is taken from the next reading.
  const initial = yield* fs.readFileString(filePath).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Readings))),
    Effect.orElseSucceed((): Readings => ({})),
  );
  const state = yield* Ref.make(initial);
  const writes = yield* Semaphore.make(1);
  const persist = writes.withPermits(1)(
    Ref.get(state).pipe(
      Effect.flatMap((readings) =>
        writeFileStringAtomically({ filePath, contents: JSON.stringify(readings) }),
      ),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.ignoreCause({ log: true }),
    ),
  );

  const stamp = Effect.fn("LimitDayStart.stamp")(function* <A>(
    apply: (readings: Readings, day: string) => [A, Readings],
  ) {
    const day = localDay(yield* Clock.currentTimeMillis);
    const [value, changed] = yield* Ref.modify(state, (readings): [[A, boolean], Readings] => {
      const [value, next] = apply(dropOtherDays(readings, day), day);
      return [[value, next !== readings], next];
    });
    if (changed) yield* persist;
    return value;
  });

  return {
    stampProviders: (providers: ReadonlyArray<ServerProvider>) =>
      stamp((readings, day) => {
        let next = readings;
        const stamped = providers.map((provider) => {
          if (provider.usageLimits === undefined) return provider;
          const scope = [provider.instanceId, provider.usageLimits.credentialFingerprint ?? null];
          const result = stampLimits(next, scope, provider.usageLimits, day);
          next = result.readings;
          return { ...provider, usageLimits: result.limits };
        });
        return [stamped, next];
      }),
    stampSources: (sources: ReadonlyArray<UsageLimitSourceSnapshot>) =>
      stamp((readings, day) => {
        let next = readings;
        const stamped = sources.map((source) => ({
          ...source,
          accounts: source.accounts.map((account) => {
            const result = stampLimits(next, [source.id, account.id], account.usageLimits, day);
            next = result.readings;
            return { ...account, usageLimits: result.limits };
          }),
        }));
        return [stamped, next];
      }),
  } satisfies LimitDayStartService;
});

export const layer = Layer.effect(LimitDayStart, make);
