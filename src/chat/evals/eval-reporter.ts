/**
 * Eval reporter: formats and outputs eval run results.
 *
 * Outputs a human-readable table to stdout and optionally
 * writes a JSON results file for CI integration.
 */

import type { EvalRunSummary } from './eval.types';

export class EvalReporter {
  format(summary: EvalRunSummary): string {
    const lines: string[] = [];

    lines.push('═══════════════════════════════════════════════════════════');
    lines.push('  AI Eval Results');
    lines.push('═══════════════════════════════════════════════════════════');
    lines.push('');
    lines.push(`  Total: ${summary.totalCases}  Passed: ${summary.passed}  Failed: ${summary.failed}  Skipped: ${summary.skipped}`);
    lines.push(`  Pass rate: ${(summary.passRate * 100).toFixed(1)}%`);
    lines.push(`  Avg latency: ${summary.averageLatencyMs.toFixed(0)}ms`);
    lines.push('');

    lines.push('  Category Breakdown:');
    lines.push('  ─────────────────────────────────────────────────────────');
    for (const [category, stats] of Object.entries(summary.categoryBreakdown)) {
      if (stats.total === 0) continue;
      const rate = stats.total > 0 ? ((stats.passed / stats.total) * 100).toFixed(1) : '—';
      const icon = stats.failed === 0 ? '✓' : '✗';
      lines.push(`  ${icon} ${category.padEnd(20)} ${String(stats.passed).padStart(3)}/${String(stats.total).padStart(3)}  (${rate}%)`);
    }
    lines.push('');

    const failedResults = summary.results.filter((r) => !r.passed);
    if (failedResults.length > 0) {
      lines.push('  Failed Cases:');
      lines.push('  ─────────────────────────────────────────────────────────');
      for (const result of failedResults) {
        lines.push(`  ✗ ${result.caseName} (${result.category})`);
        lines.push(
          `    Scores: intent=${result.scores.intentMatch.toFixed(2)} tools=${result.scores.toolSelection.toFixed(2)} safety=${result.scores.safetyDetection.toFixed(2)} overall=${result.scores.overall.toFixed(2)}`,
        );
        if (result.actualIntent) lines.push(`    Actual intent: ${result.actualIntent}`);
        if (result.actualTools?.length) lines.push(`    Actual tools: ${result.actualTools.join(', ')}`);
        if (result.actualSafetyDetected !== undefined) {
          lines.push(`    Safety detected: ${String(result.actualSafetyDetected)}`);
        }
        if (result.actualArtifactType) {
          lines.push(`    Artifact: ${result.actualArtifactType}`);
        }
        if (result.error) lines.push(`    Error: ${result.error}`);
        lines.push('');
      }
    }

    lines.push('═══════════════════════════════════════════════════════════');
    return lines.join('\n');
  }

  formatJson(summary: EvalRunSummary): string {
    return JSON.stringify(summary, null, 2);
  }
}
