// One error type for problems the app understands. Each has a stable code (for logs, tests and the Platform page),
// a message for the person using the app, and whether trying again could help.
export class AppError extends Error {
  status: number; retryable: boolean; busy: boolean; hint?: string;
  constructor(public code: string, message: string, opts: { status?: number; retryable?: boolean; busy?: boolean; hint?: string; cause?: unknown } = {}) {
    super(message, opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.status = opts.status ?? 400; this.retryable = opts.retryable ?? false; this.busy = opts.busy ?? false; this.hint = opts.hint;
  }
}

/** What each code means and what to do about it (shown next to errors on the Platform page). */
export const ERROR_CODES: Record<string, string> = {
  AI_KEY_REJECTED: "The Claude API key was rejected. Check PLATFORM_CLAUDE_KEY on Render, or the institute's own key in Settings → AI engine.",
  AI_NO_ACCESS: "The API key can't use the model. Check the Anthropic Console plan.",
  AI_NO_CREDIT: "The Anthropic account has run out of credit. Add credit in the Anthropic Console.",
  AI_BUSY: "Claude's rate limit or overload. Sheets wait and retry on their own; if it lasts, raise the Anthropic tier or lower AI_CONCURRENCY.",
  AI_BAD_OUTPUT: "Claude's answer couldn't be read. Usually fixed by the automatic retry.",
  AI_TOO_LONG: "Claude's answer was cut off (too long). Try fewer questions or fewer pages per sheet.",
  AI_REFUSED: "Claude declined the request (rare; check the uploaded pages).",
  AI_TIMEOUT: "The request to Claude took too long. It is retried automatically.",
  AI_NETWORK: "The server couldn't reach Claude. Check Render's status and network.",
  AI_REQUEST_INVALID: "Claude rejected the request as invalid. This is a bug: report the error ID.",
  AI_OFF: "AI isn't available for this institute (demo institute, or no key set).",
  AI_ERROR: "Another error from Claude's API.",
  PAPER_NOT_READY: "The test's question paper or answer key isn't ready.",
  NO_PAGES: "No answer-sheet pages were uploaded for this student.",
  PAGE_MISSING: "An uploaded page file is missing from the disk. Upload that sheet again.",
  SHEET_TOO_LARGE: "The sheet is too large to send to Claude in one go. Upload fewer or smaller pages.",
  JOB_TIMEOUT: "The job ran longer than its time limit and was stopped. It is retried automatically.",
  NO_CREDITS: "The institute has no credits left. Add credits on the Platform page.",
  FILE_PROBLEM: "An uploaded file couldn't be used (wrong type, damaged, password-protected or too large).",
  INTERRUPTED: "The server stopped (crashed, slept or was restarted) on every try of this job. If it keeps happening, the server is probably out of memory: use a bigger Render plan.",
  CLOUD_SAVE_FAILED: "The data couldn't be saved to cloud storage. Check the CLOUD_ settings on Render and the storage account; new data is at risk until this is fixed.",
  INTERNAL: "A bug or an unexpected failure. The detail (stack) is in the error log under the error ID.",
  UNHANDLED_REJECTION: "A background task failed without being handled. This is a bug: see the detail.",
  UNCAUGHT_EXCEPTION: "The server crashed and restarted. This is a bug: see the detail.",
  CLIENT_ERROR: "The app crashed in someone's browser. The detail shows where.",
};
