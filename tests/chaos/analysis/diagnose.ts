import {
    IDiagnosis,
    IFaultExecution,
    IOutage,
    IParticipantReport,
    IScenarioConfig,
    IScenarioReport,
    IServerEvidence
} from '../types';

import { IParticipantHealth } from './health';
import { OUTAGE_RULES, RUN_RULES } from './rules';

/** Everything needed to explain one scenario's outages. */
export interface IDiagnoseInputs {
    faults: readonly IFaultExecution[];
    healthByParticipant: ReadonlyMap<string, IParticipantHealth>;
    outages: readonly IOutage[];
    participants: readonly IParticipantReport[];
    scenario: IScenarioConfig;
    server: IServerEvidence;
}

/**
 * Explains every outage in a scenario.
 *
 * Each outage is attributed by the first rule that recognises it, so exactly one component is blamed
 * per outage and the reasoning behind it is named. Diagnoses that reach the same conclusion are then
 * merged, because a conference-wide interruption produces one outage per participant and reporting the
 * same explanation ten times obscures rather than informs.
 *
 * @param {IDiagnoseInputs} inputs - The scenario's outages, health and server-side evidence.
 * @returns {IDiagnosis[]} The diagnoses, most outages first.
 */
export function diagnoseScenario(inputs: IDiagnoseInputs): IDiagnosis[] {
    const diagnoses: IDiagnosis[] = [];

    // Longest first, so that when several outages merge, the evidence kept is from the worst of them.
    const ordered = [ ...inputs.outages ].sort((a, b) => b.durationMs - a.durationMs);

    for (const outage of ordered) {
        const health = inputs.healthByParticipant.get(outage.participant);

        if (!health) {
            continue;
        }

        for (const rule of OUTAGE_RULES) {
            const diagnosis = rule.evaluate({
                faults: inputs.faults,
                health,
                healthByParticipant: inputs.healthByParticipant,
                outage,
                outages: inputs.outages,
                participants: inputs.participants,
                scenario: inputs.scenario,
                scenarioId: inputs.scenario.id,
                server: inputs.server
            });

            if (diagnosis) {
                diagnoses.push(diagnosis);
                break;
            }
        }
    }

    return merge(diagnoses);
}

/**
 * Draws the conclusions that only appear when scenarios are compared.
 *
 * This is where the classic deployment signatures live — most importantly that a working two-person
 * call alongside a broken three-person one implicates the bridge, because only the latter uses it.
 *
 * @param {readonly IScenarioReport[]} scenarios - Every scenario that ran.
 * @returns {IDiagnosis[]} The run-level diagnoses.
 */
export function diagnoseRun(scenarios: readonly IScenarioReport[]): IDiagnosis[] {
    const diagnoses: IDiagnosis[] = [];

    for (const rule of RUN_RULES) {
        const diagnosis = rule.evaluate(scenarios);

        if (diagnosis) {
            diagnoses.push(diagnosis);
        }
    }

    return diagnoses;
}

/**
 * Combines diagnoses that reached the same conclusion for the same reason.
 *
 * @param {readonly IDiagnosis[]} diagnoses - The diagnoses to combine.
 * @returns {IDiagnosis[]} The merged list, most outages first.
 */
function merge(diagnoses: readonly IDiagnosis[]): IDiagnosis[] {
    const byConclusion = new Map<string, IDiagnosis>();

    for (const diagnosis of diagnoses) {
        const key = `${diagnosis.ruleId}|${diagnosis.component}|${diagnosis.explanation}`;
        const existing = byConclusion.get(key);

        if (existing) {
            existing.outageIds.push(...diagnosis.outageIds);
        } else {
            byConclusion.set(key, {
                ...diagnosis,
                outageIds: [ ...diagnosis.outageIds ]
            });
        }
    }

    const merged = [ ...byConclusion.values() ];

    for (const diagnosis of merged) {
        if (diagnosis.outageIds.length > 1) {
            diagnosis.evidence = [
                ...diagnosis.evidence,
                {
                    detail: 'the evidence above is from the longest of them',
                    signal: 'diagnosis.outageCount',
                    value: diagnosis.outageIds.length
                }
            ];
        }
    }

    return merged.sort((a, b) => b.outageIds.length - a.outageIds.length);
}
