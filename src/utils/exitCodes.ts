/** The exit codes a subcommand returns. */
export const EXIT_OK = 0;
export const EXIT_FAILED = 1;

/** Ends the process with `exitCode`, unless it is EXIT_OK. */
export function exitUnlessOk(exitCode: number): void {
    if (exitCode !== EXIT_OK) {
        process.exit(exitCode);
    }
}
