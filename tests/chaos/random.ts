/**
 * A tiny seeded pseudo random number generator.
 *
 * Every random choice the harness makes (which fault, when, how strong, against whom) comes from
 * here, so a run is fully described by its seed plus its scenario list. That is what makes a
 * failure reproducible: the report records the seed, and `--seed <n>` replays the identical
 * schedule.
 *
 * The algorithm is mulberry32 — small, fast and well distributed enough for scheduling decisions.
 * It is deliberately not cryptographically secure.
 */
export class SeededRandom {
    private _state: number;

    /**
     * @param {number} seed - The seed. The same seed always yields the same sequence.
     */
    constructor(seed: number) {
        // Force to a 32 bit unsigned integer, and avoid a zero state which degenerates.
        this._state = (seed >>> 0) || 0x9e3779b9;
    }

    /**
     * Returns the next value in [0, 1).
     *
     * @returns {number} The next value.
     */
    next(): number {
        this._state = (this._state + 0x6d2b79f5) >>> 0;

        let t = this._state;

        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);

        return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
    }

    /**
     * Returns an integer in [min, max], inclusive.
     *
     * @param {number} min - Lower bound.
     * @param {number} max - Upper bound.
     * @returns {number} The value.
     */
    int(min: number, max: number): number {
        if (max < min) {
            throw new Error(`Invalid range [${min}, ${max}]`);
        }

        return min + Math.floor(this.next() * ((max - min) + 1));
    }

    /**
     * Picks one element of a non-empty array.
     *
     * @param {T[]} items - The candidates.
     * @returns {T} The chosen element.
     */
    pick<T>(items: readonly T[]): T {
        if (items.length === 0) {
            throw new Error('Cannot pick from an empty array');
        }

        return items[this.int(0, items.length - 1)];
    }

    /**
     * Returns a shuffled copy of the input, using Fisher-Yates.
     *
     * @param {T[]} items - The input, which is not modified.
     * @returns {T[]} A shuffled copy.
     */
    shuffle<T>(items: readonly T[]): T[] {
        const copy = [ ...items ];

        for (let i = copy.length - 1; i > 0; i--) {
            const j = this.int(0, i);

            [ copy[i], copy[j] ] = [ copy[j], copy[i] ];
        }

        return copy;
    }
}
