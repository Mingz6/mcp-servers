/**
 * One JSON line on stdout, then exit once all of it is written. On macOS a pipe takes 64 KB at a time and
 * process.stdout writes to it asynchronously, so console.log followed by process.exit cut a long answer mid-string
 * (msgraph's mail threads, 2026-12-04). The reader of this line is a script waiting on the pipe.
 */
export function emit(result: Record<string, unknown>, code = 0): void {
  process.stdout.write(JSON.stringify(result) + "\n", () => process.exit(code));
}
