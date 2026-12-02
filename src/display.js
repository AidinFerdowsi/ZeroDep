export function display(command, report) {
  const lines = [];
  if (command === 'verify') {
    lines.push(
      report.package + ' — ' + report.status + (report.applied ? ' and applied' : ''),
      'Node ' + report.node
    );
    for (const issue of report.issues) lines.push('  ' + issue);
    for (const check of report.checks)
      lines.push(
        `  [${check.passed ? 'pass' : 'fail'}] ${check.side}  ${check.command}`,
        ...(check.output ? [check.output] : [])
      );
    if (report.dependencies) {
      const d = report.dependencies;
      lines.push(
        `Direct runtime dependencies: ${d.directBefore} → ${d.directAfter}`,
        'Package versions removed (' + d.basis + '): ' + (d.versionsRemoved.join(', ') || 'none')
      );
      for (const chain of d.remainingPaths) lines.push('  Remaining path: ' + chain.join(' → '));
    }
    for (const change of report.changes ?? [])
      lines.push(`  ${change.file}  +${change.added ?? '?'}/-${change.removed ?? '?'}`);
  } else {
    lines.push(report.project + (report.nodeRange ? '  (Node ' + report.nodeRange + ')' : ''));
    if (report.packages?.length === 0) lines.push('No direct runtime dependencies.');
    for (const pkg of report.packages ?? [report]) {
      lines.push(
        `${pkg.name}@${pkg.version ?? '?'}  ·  ${pkg.filesUsing} referencing file(s)  ·  ${pkg.removableLockLocations} potentially removable lock location(s)`
      );
      for (const concern of pkg.concerns) lines.push('  ' + concern);
    }
  }
  for (const ref of [...(report.references ?? []), ...(report.uncertainties ?? [])]) {
    lines.push(`  ${ref.file}:${ref.line}  ${ref.kind ?? 'unresolved'}  ${ref.detail}`);
  }
  if (report.workspace) {
    for (const key of ['baseline', 'candidate', 'original']) lines.push(key + ': ' + report.workspace[key]);
  }
  return lines.join('\n');
}
