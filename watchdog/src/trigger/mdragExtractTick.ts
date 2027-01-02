import { schedules, logger } from "@trigger.dev/sdk";
import { getSecret } from "@datacrew/trigger-shared";
import {
  EXTRACT_TICK_ENABLED,
  extractTickSchedule,
  runExtractTick,
  TICK_TTL,
} from "../lib/extractTickCore.js";

/**
 * Calls the mdrag extraction service's tick each minute
 * (jaewilson07/trigger-dev-workflows#387). Off until `EXTRACT_TICK_ENABLED` in
 * `../lib/extractTickCore.ts` is true; the rules live there too.
 *
 * One at a time, no retry, and a tick that cannot start within `TICK_TTL` is
 * expired instead of queueing behind a slow one.
 */
export const mdragExtractTick = schedules.task({
  id: "mdrag-extract-tick",
  ...extractTickSchedule(EXTRACT_TICK_ENABLED),
  queue: { concurrencyLimit: 1 },
  ttl: TICK_TTL,
  retry: { maxAttempts: 1 },
  maxDuration: 60,
  run: async (): Promise<{ started: number }> => {
    logger.info("starting mdrag-extract-tick");
    try {
      const result = await runExtractTick({ getSecret, fetch });
      logger.info("completed mdrag-extract-tick", { started: result.started });
      return result;
    } catch (error) {
      logger.error("failed mdrag-extract-tick", {
        message: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  },
});
