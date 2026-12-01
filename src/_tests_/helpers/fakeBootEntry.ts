import { BootEntryDependencies } from '../../devices/autostart.js';

/** The program the fake writes into the boot entry, as the installer's binary would. */
export const INSTALLED_PROGRAM = '/home/user/.pinggy/bin/pinggy';

export interface FakeBootEntryOptions {
    platform?: NodeJS.Platform;
    /** Whether a boot entry exists at the start. Default: no. */
    present?: boolean;
    /** The program an existing boot entry runs. Default: INSTALLED_PROGRAM. */
    program?: string | null;
    refusal?: string | null;
    /** Default: true, as Linux with lingering. */
    startsBeforeSignIn?: boolean;
    installError?: string;
    removeError?: string;
}

/**
 * A boot entry with no systemd, launchd or Task Scheduler. `install` and `remove` push to `calls` and change what
 * `read` returns.
 */
export function fakeBootEntry(options: FakeBootEntryOptions = {}, calls: string[] = []): BootEntryDependencies {
    let present = options.present ?? false;
    let program = options.program === undefined ? INSTALLED_PROGRAM : options.program;
    return {
        platform: options.platform ?? 'linux',
        read: () => ({ present, program: present ? program : null }),
        program: () => INSTALLED_PROGRAM,
        refusal: () => options.refusal ?? null,
        startsBeforeSignIn: () => options.startsBeforeSignIn ?? true,
        username: () => 'alice',
        install: (installed) => {
            calls.push(`install boot entry ${installed}`);
            if (options.installError) throw new Error(options.installError);
            present = true;
            program = installed;
        },
        remove: () => {
            calls.push('remove boot entry');
            if (options.removeError) throw new Error(options.removeError);
            present = false;
        },
    };
}
