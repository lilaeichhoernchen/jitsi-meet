import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { SeededRandom } from './random';

describe('SeededRandom', () => {
    it('produces the same sequence for the same seed', () => {
        const first = new SeededRandom(1234);
        const second = new SeededRandom(1234);

        for (let i = 0; i < 100; i++) {
            assert.equal(second.next(), first.next(), `diverged at draw ${i}`);
        }
    });

    it('produces different sequences for different seeds', () => {
        const first = Array.from({ length: 20 }, () => new SeededRandom(1).next());
        const second = Array.from({ length: 20 }, () => new SeededRandom(2).next());

        assert.notDeepEqual(second, first);
    });

    it('stays within the unit interval', () => {
        const random = new SeededRandom(7);

        for (let i = 0; i < 5_000; i++) {
            const value = random.next();

            assert.ok(value >= 0 && value < 1, `${value} is outside [0, 1)`);
        }
    });

    it('does not degenerate on a zero seed', () => {
        const random = new SeededRandom(0);
        const draws = new Set(Array.from({ length: 20 }, () => random.next()));

        assert.ok(draws.size > 1, 'a zero seed must not produce a constant sequence');
    });

    describe('int', () => {
        it('covers the range inclusively', () => {
            const random = new SeededRandom(99);
            const seen = new Set<number>();

            for (let i = 0; i < 2_000; i++) {
                const value = random.int(3, 6);

                assert.ok(Number.isInteger(value), `${value} is not an integer`);
                assert.ok(value >= 3 && value <= 6, `${value} is outside [3, 6]`);
                seen.add(value);
            }

            assert.deepEqual([ ...seen ].sort(), [ 3, 4, 5, 6 ], 'both bounds are reachable');
        });

        it('handles a single-value range', () => {
            assert.equal(new SeededRandom(1).int(5, 5), 5);
        });

        it('rejects an inverted range rather than returning nonsense', () => {
            assert.throws(() => new SeededRandom(1).int(6, 3), /Invalid range/);
        });
    });

    describe('pick', () => {
        it('only ever returns an element of the input', () => {
            const random = new SeededRandom(5);
            const items = [ 'a', 'b', 'c' ];

            for (let i = 0; i < 200; i++) {
                assert.ok(items.includes(random.pick(items)));
            }
        });

        it('rejects an empty array', () => {
            assert.throws(() => new SeededRandom(1).pick([]), /empty/);
        });
    });

    describe('shuffle', () => {
        it('returns a permutation without modifying the input', () => {
            const random = new SeededRandom(11);
            const items = [ 1, 2, 3, 4, 5, 6, 7, 8 ];
            const shuffled = random.shuffle(items);

            assert.deepEqual(items, [ 1, 2, 3, 4, 5, 6, 7, 8 ], 'the input is untouched');
            assert.deepEqual([ ...shuffled ].sort((a, b) => a - b), items, 'every element survives exactly once');
        });

        it('shuffles the same way for the same seed', () => {
            const items = [ 1, 2, 3, 4, 5, 6, 7, 8 ];

            assert.deepEqual(new SeededRandom(3).shuffle(items), new SeededRandom(3).shuffle(items));
        });

        it('handles empty and single-element inputs', () => {
            assert.deepEqual(new SeededRandom(1).shuffle([]), []);
            assert.deepEqual(new SeededRandom(1).shuffle([ 'only' ]), [ 'only' ]);
        });
    });
});
