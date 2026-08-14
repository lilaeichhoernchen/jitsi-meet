import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { aScenario, aScenarioReport } from '../fixtures';
import { IChaosReport, IDiagnosis, ISloResult } from '../types';

import { renderJUnit } from './junit';

/**
 * A report wrapping the given scenarios.
 *
 * @param {IChaosReport['scenarios']} scenarios - The scenarios.
 * @param {Partial<IChaosReport>} overrides - Fields to change.
 * @returns {IChaosReport} The report.
 */
function aReport(scenarios: IChaosReport['scenarios'], overrides: Partial<IChaosReport> = {}): IChaosReport {
    return {
        createdAt: '2026-01-01T00:00:00.000Z',
        durationMs: 60_000,
        environment: {
            baseUrl: 'https://web/',
            cpuCount: 8,
            nodeVersion: 'v24.0.0',
            platform: 'Linux 6.0',
            sutMode: 'managed',
            totalMemoryMb: 16_384
        },
        outcome: 'pass',
        runId: 'run-1',
        runLevelDiagnoses: [],
        scenarios,
        schemaVersion: 1,
        seed: 1,
        sloSummary: {
            errors: 0,
            passed: 1,
            skipped: 0,
            warnings: 0
        },
        ...overrides
    };
}

/**
 * A graded objective.
 *
 * @param {Partial<ISloResult>} overrides - Fields to change.
 * @returns {ISloResult} The result.
 */
function aSlo(overrides: Partial<ISloResult> = {}): ISloResult {
    return {
        actual: 1,
        comparison: 'min',
        description: 'Everything is fine.',
        id: 'join.success',
        outcome: 'pass',
        severity: 'error',
        threshold: 1,
        unit: 'ratio',
        ...overrides
    };
}

/**
 * A diagnosis.
 *
 * @param {Partial<IDiagnosis>} overrides - Fields to change.
 * @returns {IDiagnosis} The diagnosis.
 */
function aDiagnosis(overrides: Partial<IDiagnosis> = {}): IDiagnosis {
    return {
        component: 'jvb',
        confidence: 'high',
        evidence: [ {
            detail: 'never usable',
            signal: 'transport.iceConnectionState',
            value: 'failed'
        } ],
        explanation: 'Media could not cross the bridge.',
        outageIds: [ 'test-p01-audio-1' ],
        remediation: 'Open UDP/10000.',
        ruleId: 'BRIDGE_MEDIA_PATH_BLOCKED',
        scenarioIds: [ 'test' ],
        ...overrides
    };
}

/**
 * Counts non-overlapping occurrences of a substring.
 *
 * @param {string} haystack - The text to search.
 * @param {string} needle - What to count.
 * @returns {number} The count.
 */
function occurrences(haystack: string, needle: string): number {
    return haystack.split(needle).length - 1;
}

describe('renderJUnit', () => {
    it('emits a well-formed document with one suite per scenario', () => {
        const xml = renderJUnit(aReport([
            aScenarioReport({ sloResults: [ aSlo() ] }),
            aScenarioReport({
                config: aScenario({ id: 'tier-10' }),
                sloResults: [ aSlo() ]
            })
        ]));

        assert.match(xml, /^<\?xml version="1\.0" encoding="UTF-8"\?>\n/);
        assert.equal(occurrences(xml, '<testsuites'), 1);
        assert.equal(occurrences(xml, '<testsuite '), 2);
        assert.equal(occurrences(xml, '<testsuite'), occurrences(xml, '</testsuite>') + 1, 'suites are balanced');
        assert.match(xml, /classname="chaos\.tier-10"/);
    });

    it('reports a failed objective as a failure', () => {
        const xml = renderJUnit(aReport([ aScenarioReport({
            outcome: 'fail',
            sloResults: [ aSlo({
                actual: 0.5,
                outcome: 'fail'
            }) ]
        }) ], {
            outcome: 'fail',
            sloSummary: {
                errors: 1,
                passed: 0,
                skipped: 0,
                warnings: 0
            }
        }));

        assert.match(xml, /<failure message="join\.success not met">/);
        assert.match(xml, /failures="1"/);
    });

    it('reports a warning without failing the suite', () => {
        const xml = renderJUnit(aReport([ aScenarioReport({
            sloResults: [ aSlo({
                id: 'diagnosis.coverage',
                outcome: 'fail',
                severity: 'warn'
            }) ]
        }) ]));

        assert.match(xml, /<system-out>WARNING:/);
        assert.doesNotMatch(xml, /<failure/, 'a warning is not a failure');
    });

    it('attaches the diagnosis to the interruption-budget failure', () => {
        const xml = renderJUnit(aReport([ aScenarioReport({
            diagnoses: [ aDiagnosis() ],
            outcome: 'fail',
            sloResults: [ aSlo({
                actual: 2,
                comparison: 'max',
                id: 'outage.withinBudget',
                outcome: 'fail',
                threshold: 0,
                unit: 'count'
            }) ]
        }) ]));

        assert.match(xml, /BRIDGE_MEDIA_PATH_BLOCKED/);
        assert.match(xml, /Open UDP\/10000/, 'the remediation reaches the CI view');
    });

    it('surfaces a cross-scenario finding as its own failing suite', () => {
        const xml = renderJUnit(aReport([ aScenarioReport({ sloResults: [ aSlo() ] }) ], {
            outcome: 'fail',
            runLevelDiagnoses: [ aDiagnosis({
                explanation: 'Two participants worked but three did not.',
                outageIds: [],
                ruleId: 'BRIDGE_UNREACHABLE_AT_SCALE'
            }) ]
        }));

        assert.match(xml, /name="chaos\.run"/);
        assert.match(xml, /name="BRIDGE_UNREACHABLE_AT_SCALE"/);
        assert.match(xml, /Two participants worked but three did not\./);
    });

    it('records a scenario that aborted as an error', () => {
        const xml = renderJUnit(aReport([ aScenarioReport({
            error: 'No participant managed to join the conference',
            outcome: 'error',
            sloResults: []
        }) ]));

        assert.match(xml, /<error message="No participant managed to join the conference"\/>/);
    });

    it('escapes characters that would otherwise break the document', () => {
        const xml = renderJUnit(aReport([ aScenarioReport({
            error: 'bad <tag> & "quote" \u0000 and \u0007',
            outcome: 'error',
            sloResults: []
        }) ]));

        assert.match(xml, /bad &lt;tag&gt; &amp; &quot;quote&quot;/);
        assert.doesNotMatch(xml, /[\u0000-\u0008]/u, 'control characters are stripped, not emitted');

        // Every angle bracket left in the document belongs to markup, so tag and attribute counts stay
        // consistent.
        assert.equal(occurrences(xml, '<testcase'), 1);
    });

    it('marks an unmeasurable objective as skipped', () => {
        const xml = renderJUnit(aReport([ aScenarioReport({
            sloResults: [ aSlo({
                actual: null,
                detail: 'nothing to measure',
                outcome: 'skipped'
            }) ]
        }) ]));

        assert.match(xml, /<skipped message="nothing to measure"\/>/);
        assert.match(xml, /skipped="1"/);
    });
});
