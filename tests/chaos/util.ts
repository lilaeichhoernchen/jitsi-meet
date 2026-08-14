/**
 * Resolves after the given delay.
 *
 * @param {number} ms - How long to wait.
 * @returns {Promise<void>}
 */
export function sleep(ms: number): Promise<void> {
    return new Promise(resolve => {
        setTimeout(resolve, ms);
    });
}

/**
 * Polls a predicate until it returns true or the timeout expires.
 *
 * @param {Function} predicate - Evaluated repeatedly; exceptions count as "not yet".
 * @param {object} options - Timeout, poll interval and the message for the timeout error.
 * @returns {Promise<void>} Resolves once the predicate held.
 */
export async function waitUntil(
        predicate: () => Promise<boolean> | boolean,
        options: { intervalMs?: number; message: string; timeoutMs: number; }): Promise<void> {
    const intervalMs = options.intervalMs ?? 500;
    const deadline = Date.now() + options.timeoutMs;

    for (;;) {
        let held = false;

        try {
            held = await predicate();
        } catch {
            held = false;
        }

        if (held) {
            return;
        }

        if (Date.now() >= deadline) {
            throw new Error(`${options.message} (waited ${options.timeoutMs}ms)`);
        }

        await sleep(intervalMs);
    }
}

/**
 * Returns the given percentile of a sample set, using nearest-rank interpolation.
 *
 * @param {number[]} values - The samples. Not modified.
 * @param {number} percentile - The percentile in [0, 100].
 * @returns {number | null} The value, or null when there are no samples.
 */
export function percentileOf(values: readonly number[], percentile: number): number | null {
    if (values.length === 0) {
        return null;
    }

    const sorted = [ ...values ].sort((a, b) => a - b);
    const rank = Math.ceil((percentile / 100) * sorted.length) - 1;

    return sorted[Math.min(Math.max(rank, 0), sorted.length - 1)];
}

/**
 * Constrains a value to a range.
 *
 * @param {number} value - The input.
 * @param {number} min - Lower bound.
 * @param {number} max - Upper bound.
 * @returns {number} The constrained value.
 */
export function clamp(value: number, min: number, max: number): number {
    return Math.min(Math.max(value, min), max);
}

/**
 * Formats a duration for human-readable log output.
 *
 * @param {number | null} ms - The duration, or null.
 * @returns {string} A short representation such as "1.4s" or "n/a".
 */
export function formatMs(ms: number | null): string {
    if (ms === null) {
        return 'n/a';
    }

    return ms < 1_000 ? `${Math.round(ms)}ms` : `${(ms / 1_000).toFixed(1)}s`;
}

/**
 * Returns the message of an unknown thrown value.
 *
 * @param {unknown} error - The caught value.
 * @returns {string} A message safe to log and to put in a report.
 */
export function errorMessage(error: unknown): string {
    if (error instanceof Error) {
        return error.message;
    }

    return String(error);
}

/**
 * Runs an async mapper over items with a bounded number in flight.
 *
 * Used when joining participants, so a 25 participant tier does not open 25 browser sessions in the
 * same instant and time out on a cold cache.
 *
 * @param {T[]} items - The inputs.
 * @param {number} limit - Maximum number of concurrent operations.
 * @param {Function} mapper - The operation.
 * @returns {Promise<R[]>} Results in input order.
 */
export async function mapWithConcurrency<T, R>(
        items: readonly T[],
        limit: number,
        mapper: (item: T, index: number) => Promise<R>): Promise<R[]> {
    const results = new Array<R>(items.length);
    let next = 0;

    const workers = Array.from({ length: clamp(limit, 1, Math.max(items.length, 1)) }, async () => {
        for (;;) {
            const index = next++;

            if (index >= items.length) {
                return;
            }

            results[index] = await mapper(items[index], index);
        }
    });

    await Promise.all(workers);

    return results;
}
