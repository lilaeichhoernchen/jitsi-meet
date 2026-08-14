import { IChaosReport, IDiagnosis, IScenarioReport, ISloResult } from '../types';

/**
 * Escapes text for inclusion in XML.
 *
 * @param {string} value - The text.
 * @returns {string} The escaped text.
 */
function escapeXml(value: string): string {
    return value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;')

        // Control characters other than tab, newline and carriage return are not valid in XML 1.0, and
        // a stray one in a log line would make the whole report unparseable.
        .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/gu, '');
}

/**
 * Renders a diagnosis as the body of a failure message.
 *
 * @param {IDiagnosis} diagnosis - The diagnosis.
 * @returns {string} Plain text.
 */
function renderDiagnosis(diagnosis: IDiagnosis): string {
    const lines = [
        `[${diagnosis.ruleId}] ${diagnosis.component} (${diagnosis.confidence} confidence)`,
        diagnosis.explanation,
        `Remediation: ${diagnosis.remediation}`
    ];

    if (diagnosis.outageIds.length > 0) {
        lines.push(`Interruptions: ${diagnosis.outageIds.join(', ')}`);
    }

    for (const evidence of diagnosis.evidence) {
        lines.push(`  - ${evidence.signal} = ${evidence.value}${evidence.detail ? ` (${evidence.detail})` : ''}`);
    }

    return lines.join('\n');
}

/**
 * Renders one objective as a `testcase` element.
 *
 * Warnings are reported as passing cases with their detail in `system-out`. A CI gate should reflect
 * the same decision the harness made, and warnings deliberately do not fail a run.
 *
 * @param {IScenarioReport} scenario - The scenario the objective belongs to.
 * @param {ISloResult} result - The graded objective.
 * @param {readonly IDiagnosis[]} diagnoses - Diagnoses to attach when the objective concerns outages.
 * @returns {string} The XML.
 */
function renderSlo(
        scenario: IScenarioReport,
        result: ISloResult,
        diagnoses: readonly IDiagnosis[]): string {
    const name = escapeXml(result.id);
    const classname = escapeXml(`chaos.${scenario.config.id}`);

    if (result.outcome === 'skipped') {
        return `    <testcase classname="${classname}" name="${name}">\n`
            + `      <skipped message="${escapeXml(result.detail ?? 'nothing to measure')}"/>\n`
            + '    </testcase>\n';
    }

    const measurement = `${result.description}\n`
        + `Measured ${result.actual} ${result.unit}, required ${result.comparison} ${result.threshold} `
        + `${result.unit}.${result.detail ? `\n${result.detail}` : ''}`;

    if (result.outcome === 'pass') {
        return `    <testcase classname="${classname}" name="${name}"/>\n`;
    }

    // The diagnoses are attached to the interruption-budget objective, because that is the one a reader
    // wants an explanation for: it says media broke, and they say which component broke it.
    const attached = result.id === 'outage.withinBudget' && diagnoses.length > 0
        ? `\n\nDiagnosis:\n${diagnoses.map(renderDiagnosis).join('\n\n')}`
        : '';
    const body = escapeXml(`${measurement}${attached}`);

    if (result.severity === 'warn') {
        return `    <testcase classname="${classname}" name="${name}">\n`
            + `      <system-out>WARNING: ${body}</system-out>\n`
            + '    </testcase>\n';
    }

    return `    <testcase classname="${classname}" name="${name}">\n`
        + `      <failure message="${escapeXml(`${result.id} not met`)}">${body}</failure>\n`
        + '    </testcase>\n';
}

/**
 * Renders a scenario as a `testsuite` element.
 *
 * @param {IScenarioReport} scenario - The scenario.
 * @returns {string} The XML.
 */
function renderScenario(scenario: IScenarioReport): string {
    const failures = scenario.sloResults.filter(r => r.outcome === 'fail' && r.severity === 'error').length;
    const skipped = scenario.sloResults.filter(r => r.outcome === 'skipped').length;
    const durationSeconds = Math.max(scenario.phases.recoveryEndMs - scenario.phases.baselineStartMs, 0) / 1_000;
    const cases = scenario.sloResults
        .map(result => renderSlo(scenario, result, scenario.diagnoses))
        .join('');
    const attributes = [
        `name="${escapeXml(`chaos.${scenario.config.id}`)}"`,
        `tests="${scenario.sloResults.length}"`,
        `failures="${failures}"`,
        `skipped="${skipped}"`,
        `time="${durationSeconds.toFixed(3)}"`
    ].join(' ');

    // A scenario that never got off the ground has no objectives to report, so the error itself is the
    // single case; otherwise the failure would vanish from the CI view entirely.
    if (scenario.error !== undefined) {
        return `  <testsuite ${attributes}>\n`
            + `    <testcase classname="${escapeXml(`chaos.${scenario.config.id}`)}" name="scenario">\n`
            + `      <error message="${escapeXml(scenario.error)}"/>\n`
            + '    </testcase>\n'
            + cases
            + '  </testsuite>\n';
    }

    return `  <testsuite ${attributes}>\n${cases}  </testsuite>\n`;
}

/**
 * Renders the run-level diagnoses as their own suite.
 *
 * These rules only fire when something is wrong, so each one that fired is a failure. This is where
 * the cross-tier conclusions surface in a CI view — most importantly the one that reads "two
 * participants worked and three did not, so look at the bridge".
 *
 * @param {IChaosReport} report - The report.
 * @returns {string} The XML, or an empty string when nothing fired.
 */
function renderRunDiagnoses(report: IChaosReport): string {
    if (report.runLevelDiagnoses.length === 0) {
        return '';
    }

    const cases = report.runLevelDiagnoses.map(diagnosis =>
        `    <testcase classname="chaos.run" name="${escapeXml(diagnosis.ruleId)}">\n`
        + `      <failure message="${escapeXml(`${diagnosis.component}: ${diagnosis.explanation}`)}">`
        + `${escapeXml(renderDiagnosis(diagnosis))}</failure>\n`
        + '    </testcase>\n').join('');

    return `  <testsuite name="chaos.run" tests="${report.runLevelDiagnoses.length}" `
        + `failures="${report.runLevelDiagnoses.length}" skipped="0" time="0">\n${cases}  </testsuite>\n`;
}

/**
 * Renders the report as JUnit XML.
 *
 * Written by hand rather than through a builder library: the only builder already in the repository
 * ships no type declarations, and the document is small enough that hand-rendering costs less than
 * the untyped dependency.
 *
 * @param {IChaosReport} report - The report.
 * @returns {string} A JUnit XML document.
 */
export function renderJUnit(report: IChaosReport): string {
    const suites = report.scenarios.map(renderScenario).join('') + renderRunDiagnoses(report);
    const tests = report.scenarios.reduce((sum, scenario) => sum + scenario.sloResults.length, 0)
        + report.runLevelDiagnoses.length;
    const failures = report.sloSummary.errors + report.runLevelDiagnoses.length;

    return '<?xml version="1.0" encoding="UTF-8"?>\n'
        + `<testsuites name="jitsi-chaos" tests="${tests}" failures="${failures}" `
        + `time="${(report.durationMs / 1_000).toFixed(3)}">\n`
        + suites
        + '</testsuites>\n';
}
