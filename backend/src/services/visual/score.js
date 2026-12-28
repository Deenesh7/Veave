/**
 * The visual verdict of an edit: one outcome, a confidence from 0 to 1 with the factors it is made of, and the reasons, from the
 * classified findings (scope.js) of every compared route and window size.
 *
 * Outcomes, decided in this order (the first that applies):
 *   RETRY            an unexpected change (potential or severe regression) remains and a correction can still run: the edit pipeline has a
 *                    correction callback, correction rounds are left (INCREMENTAL_VISUAL_MAX_REPAIRS) and the job's budget allows another
 *                    visual correction call (executionBudget).
 *   REJECTED         a severe regression remains and no correction can run (none left, or none possible).
 *   INCOMPLETE       the comparison could not be completed: fewer compared pairs than VISUAL_MIN_COVERAGE requires (a render failed, was
 *                    refused by the render budget, or the page before the edit could not be measured), or a pair's renders were unstable
 *                    (they did not settle, or a calibration render of the same files differed beyond the noise margin).
 *   REVIEW_REQUIRED  a potential regression remains (not severe, not correctable), or nothing unexpected was found but the confidence is
 *                    below VISUAL_PASS_CONFIDENCE.
 *   PASS             no unexpected change, the comparison complete and stable, and the confidence at least VISUAL_PASS_CONFIDENCE.
 *
 * Nothing incomplete ever passes, and every threshold and weight comes from config/aiConfig.js (visualSettings().score).
 */
const OUTCOMES = Object.freeze({ PASS: 'PASS', RETRY: 'RETRY', REVIEW_REQUIRED: 'REVIEW_REQUIRED', REJECTED: 'REJECTED', INCOMPLETE: 'INCOMPLETE' });
const UNEXPECTED = new Set(['potential', 'severe']);

const round = (value) => Math.round(value * 1000) / 1000;

/**
 * `slots`: the classified comparison slots (scope.classify(...).slots, plus `stable`/`unstableReason` from calibration), each
 * { route, viewport, compared, reason, findings, match: { share }, stable }. `retry`: { available, reason } (whether a correction can run).
 */
function score({ slots = [], retry = { available: false, reason: 'no correction is possible' }, settings = require('../../config/aiConfig').visualSettings().score, budgetStop = null } = {}) {
  const planned = slots.length;
  const compared = slots.filter((slot) => slot.compared);
  const findings = compared.flatMap((slot) => slot.findings || []);
  const unexpected = findings.filter((finding) => UNEXPECTED.has(finding.class));
  const severe = unexpected.filter((finding) => finding.class === 'severe');
  const unstable = compared.filter((slot) => slot.stable === false);

  const coverage = planned ? compared.length / planned : 0;
  const identity = compared.length ? compared.reduce((sum, slot) => sum + (slot.match?.share ?? 0), 0) / compared.length : 0;
  const stability = planned ? (compared.length - unstable.length) / planned : 0;
  const load = unexpected.reduce((sum, finding) => sum + (settings.severityWeights[finding.class] || 0), 0);
  const severity = Math.max(0, 1 - load / settings.severityScale);
  const scope = findings.length ? findings.filter((finding) => !UNEXPECTED.has(finding.class)).length / findings.length : 1;
  const factors = { coverage: round(coverage), identity: round(identity), stability: round(stability), severity: round(severity), scope: round(scope) };
  const totalWeight = Object.values(settings.weights).reduce((sum, weight) => sum + weight, 0);
  const confidence = round(Object.entries(settings.weights).reduce((sum, [name, weight]) => sum + weight * factors[name], 0) / totalWeight);

  const reasons = [];
  const notCompared = slots.filter((slot) => !slot.compared).map((slot) => `${slot.route} at ${slot.viewport}: ${slot.reason || 'not compared'}`);
  const incomplete = coverage < settings.minCoverage || unstable.length > 0 || !planned;
  const describe = (list) => list.slice(0, 4).map((finding) => `${finding.kind}${finding.label ? ` "${String(finding.label).slice(0, 40)}"` : ''} (${finding.route} at ${finding.viewport})`).join('; ');

  let outcome;
  if (unexpected.length && retry.available) {
    outcome = OUTCOMES.RETRY;
    reasons.push(`${unexpected.length} unexpected change(s) can still be corrected: ${describe(unexpected)}`);
  } else if (severe.length) {
    outcome = OUTCOMES.REJECTED;
    reasons.push(`${severe.length} severe regression(s) remain${retry.reason ? ` and ${retry.reason}` : ''}: ${describe(severe)}`);
  } else if (incomplete) {
    outcome = OUTCOMES.INCOMPLETE;
    if (!planned) reasons.push('nothing was planned for comparison');
    if (coverage < settings.minCoverage) reasons.push(`only ${compared.length} of ${planned} route/window pair(s) were compared (at least ${Math.round(settings.minCoverage * 100)}% required)`);
    if (notCompared.length) reasons.push(`not compared: ${notCompared.slice(0, 4).join('; ')}${notCompared.length > 4 ? ` (+${notCompared.length - 4} more)` : ''}`);
    if (unstable.length) reasons.push(`unstable rendering: ${unstable.slice(0, 3).map((slot) => `${slot.route} at ${slot.viewport} (${slot.unstableReason || 'renders disagreed'})`).join('; ')}`);
  } else if (unexpected.length) {
    outcome = OUTCOMES.REVIEW_REQUIRED;
    reasons.push(`${unexpected.length} change(s) outside the request need review${retry.reason ? ` (${retry.reason})` : ''}: ${describe(unexpected)}`);
  } else if (confidence < settings.passConfidence) {
    outcome = OUTCOMES.REVIEW_REQUIRED;
    reasons.push(`no unexpected change was found, but the confidence ${confidence} is below ${settings.passConfidence} (${Object.entries(factors).filter(([, value]) => value < 1).map(([name, value]) => `${name} ${value}`).join(', ')})`);
  } else {
    outcome = OUTCOMES.PASS;
    reasons.push(`every change is expected or a consequence of the request across ${compared.length} route/window pair(s) (confidence ${confidence})`);
  }
  if (budgetStop) reasons.push(`the render budget stopped the comparison: ${budgetStop}`);
  const counts = { expected: 0, harmless: 0, potential: 0, severe: 0 };
  for (const finding of findings) if (finding.class in counts) counts[finding.class] += 1;
  return { outcome, confidence, factors, reasons, counts, planned, compared: compared.length, notCompared, unstable: unstable.length };
}

module.exports = { OUTCOMES, score };
