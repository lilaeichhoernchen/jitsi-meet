import fs from 'fs';
import path from 'path';

import { logger } from '../logger';
import { outputDir } from '../paths';
import { IChaosReport, IDiagnosis, IScenarioReport } from '../types';
import { formatMs } from '../util';

import { renderJUnit } from './junit';

const log = logger.child('report');

/** Where the run's artifacts ended up. */
export interface IWrittenReport {
    jsonPath: string;
    junitPath: string;
    summaryPath: string;
}

/**
 * Writes the machine-readable report, the JUnit results and a human summary.
 *
 * @param {IChaosReport} report - The report.
 * @returns {IWrittenReport} Where each artifact was written.
 */
export function writeReport(report: IChaosReport): IWrittenReport {
    const directory = outputDir();

    fs.mkdirSync(directory, { recursive: true });

    const jsonPath = path.join(directory, 'report.json');
    const junitPath = path.join(directory, 'junit.xml');
    const summaryPath = path.join(directory, 'summary.txt');
    const summary = renderSummary(report);

    fs.writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`);
    fs.writeFileSync(junitPath, renderJUnit(report));
    fs.writeFileSync(summaryPath, summary);

    log.info(`Report written to ${jsonPath}`);
    log.info(`JUnit results written to ${junitPath}`);

    return {
        junitPath,
        jsonPath,
        summaryPath
    };
}

/**
 * Renders the summary a person reads first.
 *
 * Ordered by what someone looking at a red build needs: the verdict, then which objectives were
 * missed, then what the harness concluded about why.
 *
 * @param {IChaosReport} report - The report.
 * @returns {string} Plain text.
 */
export function renderSummary(report: IChaosReport): string {
    const lines: string[] = [
        '='.repeat(96),
        `Jitsi chaos run ${report.runId}`,
        `Outcome: ${report.outcome.toUpperCase()}   seed: ${report.seed}   `
            + `duration: ${formatMs(report.durationMs)}`,
        `Target: ${report.environment.baseUrl} (${report.environment.sutMode})`,
        `Objectives: ${report.sloSummary.passed} passed, ${report.sloSummary.errors} failed, `
            + `${report.sloSummary.warnings} warned, ${report.sloSummary.skipped} not measurable`,
        '='.repeat(96),
        ''
    ];

    for (const scenario of report.scenarios) {
        lines.push(...renderScenarioSummary(scenario));
    }

    if (report.runLevelDiagnoses.length > 0) {
        lines.push('Cross-scenario findings', '-'.repeat(96));

        for (const diagnosis of report.runLevelDiagnoses) {
            lines.push(...renderDiagnosisSummary(diagnosis));
        }
    }

    if (report.outcome === 'pass') {
        lines.push('No objective was missed.', '');
    }

    lines.push(`Replay this exact run with: npm run chaos -- --seed ${report.seed} --tiers `
        + `${report.scenarios.map(s => s.config.participants).join(',')}`, '');

    return lines.join('\n');
}

/**
 * Renders one scenario's part of the summary.
 *
 * @param {IScenarioReport} scenario - The scenario.
 * @returns {string[]} Lines.
 */
function renderScenarioSummary(scenario: IScenarioReport): string[] {
    const lines: string[] = [
        `${scenario.config.id}  ${scenario.outcome.toUpperCase()}  `
            + `${scenario.config.participants} participant(s), ${scenario.config.senders} sending`,
        '-'.repeat(96)
    ];

    if (scenario.skipReason !== undefined) {
        lines.push(`  Skipped: ${scenario.skipReason}`, '');

        return lines;
    }

    if (scenario.error !== undefined) {
        lines.push(`  Aborted: ${scenario.error}`);
    }

    const joined = scenario.participants.filter(p => p.joinedAtMs !== null).length;
    const injected = scenario.faults.filter(f => f.status === 'healed' || f.status === 'injected').length;
    const skippedFaults = scenario.faults.filter(f => f.status === 'skipped');

    lines.push(
        `  Joined: ${joined}/${scenario.participants.length}`,
        `  Faults: ${injected} injected, ${skippedFaults.length} skipped`,
        `  Interruptions: ${scenario.outages.length}, `
            + `${scenario.outages.filter(o => o.overBudget).length} beyond budget`);

    for (const fault of skippedFaults) {
        lines.push(`    skipped ${fault.id} ${fault.type}: ${fault.skipReason ?? 'no reason recorded'}`);
    }
    for (const kind of scenario.skippedFaultKinds) {
        lines.push(`    not exercised: ${kind}`);
    }

    const missed = scenario.sloResults.filter(result => result.outcome === 'fail');

    if (missed.length > 0) {
        lines.push('  Objectives missed:');

        for (const result of missed) {
            lines.push(
                `    ${result.severity === 'error' ? 'FAIL' : 'WARN'} ${result.id}: `
                + `${result.actual} (needs ${result.comparison} ${result.threshold} ${result.unit})`
                + `${result.detail ? ` — ${result.detail}` : ''}`);
        }
    }

    if (scenario.diagnoses.length > 0) {
        lines.push('  Diagnosis:');

        for (const diagnosis of scenario.diagnoses) {
            lines.push(...renderDiagnosisSummary(diagnosis).map(line => `  ${line}`));
        }
    }

    lines.push('');

    return lines;
}

/**
 * Renders one diagnosis.
 *
 * @param {IDiagnosis} diagnosis - The diagnosis.
 * @returns {string[]} Lines.
 */
function renderDiagnosisSummary(diagnosis: IDiagnosis): string[] {
    const scope = diagnosis.outageIds.length > 0
        ? ` (${diagnosis.outageIds.length} interruption${diagnosis.outageIds.length === 1 ? '' : 's'})`
        : '';

    return [
        `  [${diagnosis.ruleId}] ${diagnosis.component}, ${diagnosis.confidence} confidence${scope}`,
        ...wrap(diagnosis.explanation, 90).map(line => `      ${line}`),
        ...wrap(`Remediation: ${diagnosis.remediation}`, 90).map(line => `      ${line}`),
        ''
    ];
}

/**
 * Wraps text to a width, for readable terminal output.
 *
 * @param {string} text - The text.
 * @param {number} width - The maximum line length.
 * @returns {string[]} The wrapped lines.
 */
function wrap(text: string, width: number): string[] {
    const words = text.split(/\s+/u).filter(Boolean);
    const lines: string[] = [];
    let current = '';

    for (const word of words) {
        if (current.length === 0) {
            current = word;
        } else if (current.length + word.length + 1 <= width) {
            current += ` ${word}`;
        } else {
            lines.push(current);
            current = word;
        }
    }

    if (current.length > 0) {
        lines.push(current);
    }

    return lines;
}
