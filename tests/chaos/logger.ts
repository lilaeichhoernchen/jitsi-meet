import fs from 'fs';
import path from 'path';

import { config } from './config';

type Level = 'debug' | 'error' | 'info' | 'warn';

const LEVEL_ORDER: Record<Level, number> = {
    debug: 10,
    info: 20,
    warn: 30,
    error: 40
};

let logFilePath: string | undefined;

/**
 * Starts mirroring log output to a file, in addition to the console.
 *
 * Called once the output directory exists. The file is the first thing to look at when a CI run
 * fails, so it is written unbuffered.
 *
 * @param {string} filePath - Where to write the log.
 * @returns {void}
 */
export function initLogFile(filePath: string): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, '');
    logFilePath = filePath;
}

/**
 * Writes one line to the console and, when configured, to the log file.
 *
 * @param {Level} level - The severity.
 * @param {string} scope - A short label such as a scenario or participant id.
 * @param {string} message - The message.
 * @returns {void}
 */
function write(level: Level, scope: string, message: string): void {
    const threshold = config.debug ? LEVEL_ORDER.debug : LEVEL_ORDER.info;

    if (LEVEL_ORDER[level] < threshold) {
        return;
    }

    const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} [${scope}] ${message}`;

    if (level === 'error') {
        console.error(line);
    } else if (level === 'warn') {
        console.warn(line);
    } else {
        console.log(line);
    }

    if (logFilePath) {
        try {
            fs.appendFileSync(logFilePath, `${line}\n`);
        } catch {
            // A failure to write the mirror must never take down a run.
        }
    }
}

/**
 * A logger bound to a scope, so messages from a scenario or a participant are easy to follow when
 * many of them interleave.
 */
export class Logger {
    private readonly _scope: string;

    /**
     * @param {string} scope - The label to prefix messages with.
     */
    constructor(scope: string) {
        this._scope = scope;
    }

    /**
     * Returns a logger nested under this one's scope.
     *
     * @param {string} scope - The child label.
     * @returns {Logger} The child logger.
     */
    child(scope: string): Logger {
        return new Logger(`${this._scope}:${scope}`);
    }

    /**
     * Logs at debug level. Only emitted when CHAOS_DEBUG is set.
     *
     * @param {string} message - The message.
     * @returns {void}
     */
    debug(message: string): void {
        write('debug', this._scope, message);
    }

    /**
     * Logs at info level.
     *
     * @param {string} message - The message.
     * @returns {void}
     */
    info(message: string): void {
        write('info', this._scope, message);
    }

    /**
     * Logs at warn level.
     *
     * @param {string} message - The message.
     * @returns {void}
     */
    warn(message: string): void {
        write('warn', this._scope, message);
    }

    /**
     * Logs at error level.
     *
     * @param {string} message - The message.
     * @returns {void}
     */
    error(message: string): void {
        write('error', this._scope, message);
    }
}

/** The root logger. */
export const logger = new Logger('chaos');
