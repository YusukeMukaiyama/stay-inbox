// Called only after the Wrangler process exits successfully. Remote file imports
// can mix a progress tree into stdout even with --json; their data is verified by a subsequent SELECT.
export function d1CliRows<T>(stdout: string, write: boolean): T[] {
  if (write) return []
  return (JSON.parse(stdout) as { results?: T[] }[]).flatMap(x => x.results ?? [])
}
