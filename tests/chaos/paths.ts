import fs from 'fs';
import path from 'path';

import { config } from './config';

/**
 * Locates the repository root by walking up from this module.
 *
 * The harness is compiled to `build/chaos/` and run from there, while the compose files and media
 * fixtures it needs stay in the source tree. Resolving paths from the repository root rather than
 * from the current working directory means `npm run chaos` behaves the same regardless of where it
 * is invoked from. The `tests/chaos` check stops the walk from being satisfied by a nested
 * package.json such as the one in tests/prosody.
 *
 * @returns {string} The absolute path of the repository root.
 */
function findRepoRoot(): string {
    let dir = __dirname;

    for (;;) {
        if (fs.existsSync(path.join(dir, 'package.json'))
                && fs.existsSync(path.join(dir, 'tests', 'chaos'))) {
            return dir;
        }

        const parent = path.dirname(dir);

        if (parent === dir) {
            throw new Error(`Could not locate the repository root by walking up from ${__dirname}`);
        }

        dir = parent;
    }
}

/** Absolute path of the repository root. */
export const repoRoot = findRepoRoot();

/** Absolute path of the chaos harness source directory. */
const chaosSourceDir = path.join(repoRoot, 'tests', 'chaos');

/** Absolute path of the directory holding the compose files and the client Dockerfile. */
export const dockerDir = path.join(chaosSourceDir, 'docker');

/**
 * Absolute path of the directory that receives the report, logs and other artifacts.
 *
 * Resolved on each call rather than once at import, because `--output` changes the configured directory
 * after this module has loaded. A constant captured at import time would silently ignore the flag.
 *
 * @returns {string} The absolute output directory.
 */
export function outputDir(): string {
    return path.isAbsolute(config.outputDir) ? config.outputDir : path.join(repoRoot, config.outputDir);
}
