export interface BugbearOptions {
  /** Log file to append to. Default: $BUGBEAR_FILE or ./bugbear.jsonl */
  file: string
}

/** Logs one event. Extra arguments are stored as tags (strings, or Buffers as hex). */
export type BugbearLogger = (data: unknown, ...tags: Array<string | Buffer>) => void

export interface Bugbear {
  (scope: string | string[], options?: BugbearOptions): BugbearLogger
  /** One-shot form of `bugbear(scope)(data, ...tags)` */
  log(scope: string | string[], data: unknown, ...tags: Array<string | Buffer>): void
  /** Id of this process's run, stamped on every entry */
  readonly run: string
  /** Group id shared by every process one `bugbear run` started, or null outside it */
  readonly group: string | null
}

declare const bugbear: Bugbear

declare global {
  // eslint-disable-next-line no-var
  var __bugbear: Bugbear
}

export = bugbear
