/**
 * One JSON line per change, on stderr. Says what happened, to which task and bot.
 * Never logs instructions, results, notes or any token.
 */
export type AuditSink = (line: string) => void;

export const stderrSink: AuditSink = (line) => process.stderr.write(`${line}\n`);

export function audit(
  sink: AuditSink,
  event: string,
  fields: Record<string, string | number | boolean | null>,
) {
  sink(JSON.stringify({ at: new Date().toISOString(), event, ...fields }));
}
