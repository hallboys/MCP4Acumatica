// Copyright 2026 Hall Boys, Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * Limits on what one tool call may return and how long it may take. Beyond
 * either one the client gets no answer at all, so the server ends the call
 * first and tells the model what to do instead.
 *
 * Import-free, so any module can use it and `node --test` can load it.
 */

/**
 * The session path saves every answer to Durable Object storage before sending
 * it, and drops the answer without an error when that fails. One value may take
 * 8 MB there, and a single character outside Latin-1 (such as "™") makes the
 * text take two bytes per character. Protocol 2026-07-28 saves nothing, but an
 * answer this long is of no use there either, so the limit applies to both.
 */
export const MAX_ANSWER_CHARS = 4_000_000;

/**
 * Claude was seen to give up on a call after about 120 seconds. This covers the
 * whole call, including the wait for a free slot, and leaves time to store the
 * audit entry and send the reply.
 */
export const MAX_CALL_MS = 100_000;

export class AnswerTooLargeError extends Error {
  readonly characters: number;

  constructor(characters: number) {
    super(`The answer has ${characters} characters, more than the ${MAX_ANSWER_CHARS} that can be delivered.`);
    this.name = "AnswerTooLargeError";
    this.characters = characters;
  }
}

/**
 * The call ran out of time while reading from Acumatica, or before a write was
 * sent. A write that was cut off is an AcumaticaApiError with status 0 instead,
 * because it may have been saved.
 */
export class CallTimeoutError extends Error {
  constructor() {
    super(`Acumatica did not answer within ${MAX_CALL_MS / 1000} seconds, so the request was stopped.`);
    this.name = "CallTimeoutError";
  }
}

/** Wait for `work`, but no longer than `signal` allows. The work itself goes on. */
export async function untilAborted<T>(signal: AbortSignal | undefined, work: Promise<T>): Promise<T> {
  if (!signal) return work;
  let stop = () => {};
  const aborted = new Promise<never>((_, reject) => {
    stop = () => reject(signal.reason);
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop);
  });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

// A client may repeat a write that succeeded, so this must not say that nothing was saved.
const WRITE_ADVICE =
  "The change may already have been saved. Do not call this tool again on your own: " +
  "check the record in Acumatica first, or ask the user.";

/** What the model is told. Same shape as the rate-limit envelope. */
export function answerLimitEnvelope(
  error: AnswerTooLargeError | CallTimeoutError,
  isWriter: boolean
): Record<string, unknown> {
  if (error instanceof AnswerTooLargeError) {
    return {
      error: "answer_too_large",
      characters: error.characters,
      maxCharacters: MAX_ANSWER_CHARS,
      cause:
        "Acumatica returned the data, but it is too large to deliver, so none of it is included here. " +
        "This does not mean that no records were found.",
      actionRequired: isWriter ? WRITE_ADVICE :
        "Do not repeat the same request. Ask for less: a shorter date range or a more specific filter, a lower topN, " +
        "only the fields you need, or no expanded detail lines. To cover the whole range, split it into several smaller " +
        "requests that do not overlap. If you cannot narrow it, tell the user the result is too large and ask what to leave out.",
    };
  }
  return {
    error: "acumatica_too_slow",
    timeLimitSeconds: MAX_CALL_MS / 1000,
    cause:
      `${error.message} This call changed nothing in Acumatica and returned no data. ` +
      "This does not mean that no records were found.",
    actionRequired: isWriter ? WRITE_ADVICE :
      "Do not repeat the same request: it would probably take as long again, and Acumatica may still be working on this one. " +
      "Ask for less, for example with a shorter date range, a more specific filter or no expanded detail lines. " +
      "If it is still too slow or cannot be narrowed, tell the user that this request takes too long in Acumatica.",
  };
}
