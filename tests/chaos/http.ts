import http from 'http';
import https from 'https';

/** A minimal HTTP response. */
export interface IHttpResponse {
    body: string;
    status: number;
}

/**
 * Performs a GET request.
 *
 * Uses node:http/node:https rather than global fetch because the bundled system under test serves a
 * self-signed certificate, and TLS verification has to be switched off for it. Never rejects on a
 * non-2xx status; the status is returned so callers can treat "not ready yet" as data.
 *
 * @param {string} url - The URL to fetch.
 * @param {number} timeoutMs - Per-request timeout.
 * @returns {Promise<IHttpResponse>} The status and body.
 */
export function httpGet(url: string, timeoutMs = 5_000): Promise<IHttpResponse> {
    const isTls = url.startsWith('https:');
    const transport = isTls ? https : http;

    return new Promise((resolve, reject) => {
        const request = transport.get(url, {
            // The bundled SUT uses a self-signed certificate on a private network.
            rejectUnauthorized: false,
            timeout: timeoutMs
        }, response => {
            const chunks: string[] = [];

            response.setEncoding('utf8');
            response.on('data', chunk => chunks.push(chunk));
            response.on('end', () => resolve({
                body: chunks.join(''),
                status: response.statusCode ?? 0
            }));
        });

        request.on('timeout', () => {
            request.destroy(new Error(`GET ${url} timed out after ${timeoutMs}ms`));
        });
        request.on('error', reject);
    });
}

/**
 * Performs a GET request and parses the body as JSON.
 *
 * @param {string} url - The URL to fetch.
 * @param {number} timeoutMs - Per-request timeout.
 * @returns {Promise<T | undefined>} The parsed body, or undefined on a non-2xx status or bad JSON.
 */
export async function httpGetJson<T>(url: string, timeoutMs = 5_000): Promise<T | undefined> {
    const response = await httpGet(url, timeoutMs);

    if (response.status < 200 || response.status >= 300) {
        return undefined;
    }

    try {
        return JSON.parse(response.body) as T;
    } catch {
        return undefined;
    }
}
