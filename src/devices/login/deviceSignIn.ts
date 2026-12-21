import os from "os";
import { getVersion } from "../../utils/util.js";
import { DeviceIdentity, writeDeviceIdentity } from "../deviceIdentity.js";
import {
    DEVICE_LOGIN_CLIENT_TOKEN, DeviceLoginApi, DeviceLoginApiError, buildDashboardHttpUrl, createDeviceLoginApi,
} from "./loginApi.js";
import { LoginAnswer, LoginErrorType, LoginStatus } from "./login_schema.js";

/**
 * The email sign-in of `pinggy device login`, for a program with its own screen, such as the Pinggy app.
 *
 * `pinggy device login` asks its questions in a terminal (`deviceLogin.ts`). This class asks nothing: the caller
 * shows the inputs and passes the answers in.
 *
 * 1. `DeviceSignIn.start` sends the email. The dashboard emails a 6-digit code and an Approve link. Show
 *    `matchCode`, which the email's approve page shows too.
 * 2. `waitForApproval` polls in the background, so the emailed Approve link also works.
 *    `submitCode`, then `submitMfa` while the answer is `mfa_required`, sign in with what the person types.
 * 3. `finish` writes device.json (0600) with the file access answer. The caller then starts the device agent.
 *
 * The device token stays inside this object and device.json. Nothing here returns, prints or logs it.
 *
 * The Pinggy app can pass `appDeviceCode`, the `device_code` of its own login from `/oauth2/device_authorization`.
 * The dashboard's approval then signs that app login in too, and `appSignIn` says whether it will. The app polls
 * `/oauth2/token` for its tokens itself: none pass through here.
 */

const DEFAULT_SERVER = "dashboard.pinggy.io";
const MILLIS_PER_SECOND = 1000;
/** From this HTTP status up, a failed poll is the dashboard or its proxy blinking, not the sign-in ending. */
const FIRST_SERVER_ERROR_STATUS = 500;
/** A fetch that never reached the dashboard. */
const UNREACHABLE_ERROR_TYPE = "unreachable";

export const DeviceSignInStep = {
    /** Waiting for the emailed code, or the emailed Approve link. */
    Code: "code",
    /** The code was right, and the account asks for its authenticator code. */
    Mfa: "mfa",
    /** The dashboard added the device. `finish` saves it. */
    Approved: "approved",
    /** The emailed link approved the sign-in. `waitForApproval` collects the device. */
    Pending: "pending",
} as const;
export type DeviceSignInStepType = typeof DeviceSignInStep[keyof typeof DeviceSignInStep];

export interface DeviceSignInOptions {
    email: string;
    /** The dashboard's address. Defaults to dashboard.pinggy.io. */
    manage?: string;
    /** The device's name. Without it the dashboard names the device after the hostname. */
    name?: string;
    /** The Pinggy app's own login, sent as `app_device_code`. The CLI sends none. */
    appDeviceCode?: string;
}

/** The added device, without its token. */
export interface DeviceSignInResult {
    deviceAgentId: string;
    deviceName?: string;
    server: string;
    /** Signs 1 browser in, once. Only after a typed code. */
    openUrl?: string;
    /** The device's page in the dashboard. */
    deviceUrl?: string;
}

/** What the sign-in touches, so a test needs no dashboard and no disk. */
export interface DeviceSignInDependencies {
    createApi(manage?: string): DeviceLoginApi;
    writeIdentity(identity: DeviceIdentity): void;
    sleep(millis: number, signal: AbortSignal): Promise<void>;
    agentVersion(): string;
}

export function machineDeviceSignInDependencies(): DeviceSignInDependencies {
    return {
        createApi: (manage) => createDeviceLoginApi(manage),
        writeIdentity: writeDeviceIdentity,
        sleep: sleepUnlessAborted,
        agentVersion: getVersion,
    };
}

export class DeviceSignIn {
    private approved: LoginAnswer | null = null;
    private readonly abortController = new AbortController();

    private constructor(private readonly api: DeviceLoginApi,
                        private readonly deviceCode: string,
                        private readonly pollIntervalMillis: number,
                        private readonly dependencies: DeviceSignInDependencies,
                        readonly email: string,
                        readonly server: string,
                        readonly matchCode: string | undefined,
                        readonly expiresInSeconds: number,
                        /** The approval signs in the app login `appDeviceCode` named. False without one. */
                        readonly appSignIn: boolean) {
    }

    /** Sends the email. Throws {@link DeviceLoginApiError}, or an error naming the dashboard it could not reach. */
    static async start(options: DeviceSignInOptions,
                       dependencies: DeviceSignInDependencies = machineDeviceSignInDependencies()):
        Promise<DeviceSignIn> {
        const email = options.email.trim();
        if (!email) {
            throw new DeviceLoginApiError(0, "email_required", "An email is required.");
        }
        const api = dependencies.createApi(options.manage);
        const started = await callDashboard(options.manage, () => api.start({
            email,
            client_token: DEVICE_LOGIN_CLIENT_TOKEN,
            hostname: os.hostname(),
            os: os.platform(),
            arch: os.arch(),
            agent_version: dependencies.agentVersion(),
            ...(options.name ? { name: options.name } : {}),
            ...(options.appDeviceCode ? { app_device_code: options.appDeviceCode } : {}),
        }));
        return new DeviceSignIn(api, started.device_code, started.poll_interval_seconds * MILLIS_PER_SECOND,
            dependencies, email, options.manage || DEFAULT_SERVER, started.match_code, started.expires_in_seconds,
            started.app_sign_in === true);
    }

    /**
     * The 6-digit code from the email. A wrong code with attempts left throws a {@link DeviceLoginApiError} whose
     * `errorType` is `device_login_invalid_code`: ask again.
     */
    async submitCode(code: string): Promise<DeviceSignInStepType> {
        return this.record(await callDashboard(this.server, () => this.api.verifyCode(this.deviceCode, code.trim())));
    }

    /** The authenticator code, after {@link DeviceSignInStep.Mfa}. A wrong one throws as `submitCode` does. */
    async submitMfa(totp: string): Promise<DeviceSignInStepType> {
        return this.record(await callDashboard(this.server, () => this.api.verifyMfa(this.deviceCode, totp.trim())));
    }

    /**
     * Polls until the dashboard approves, by a typed code or the emailed link. Resolves at once if a code already
     * approved it, and with false after `cancel`. Throws when the sign-in ends: expired or too many wrong codes.
     */
    async waitForApproval(): Promise<boolean> {
        const signal = this.abortController.signal;
        while (!this.approved && !signal.aborted) {
            await this.dependencies.sleep(this.pollIntervalMillis, signal);
            if (this.approved || signal.aborted) {
                break;
            }
            try {
                this.record(await this.api.poll(this.deviceCode));
            } catch (err) {
                // A dropped connection or a proxy error does not end the sign-in, and the next poll tries again.
                if (err instanceof DeviceLoginApiError && err.status > 0 && err.status < FIRST_SERVER_ERROR_STATUS) {
                    throw err;
                }
            }
        }
        return this.approved !== null;
    }

    get isApproved(): boolean {
        return this.approved !== null;
    }

    /** Stops the poll. Nothing was saved, and the dashboard drops the sign-in when it expires. */
    cancel(): void {
        this.abortController.abort();
    }

    /**
     * Saves the device to device.json (0600) with the file access answer, and stops the poll.
     * The caller starts the device agent next: it reads the token from device.json.
     */
    finish(fileManager: boolean): DeviceSignInResult {
        const approved = this.approved;
        if (!approved?.token || !approved.device_agent_id) {
            throw new DeviceLoginApiError(0, "not_approved", "The sign-in is not approved yet.");
        }
        this.abortController.abort();
        this.dependencies.writeIdentity({
            device_agent_id: approved.device_agent_id,
            token: approved.token,
            server: this.server,
            enrolled_at: null,
            file_manager: fileManager,
        });
        return {
            deviceAgentId: approved.device_agent_id,
            deviceName: approved.device_name,
            server: this.server,
            openUrl: approved.open_url,
            deviceUrl: approved.device_url,
        };
    }

    private record(answer: LoginAnswer): DeviceSignInStepType {
        switch (answer.status) {
            case LoginStatus.MfaRequired:
                return DeviceSignInStep.Mfa;
            case LoginStatus.Pending:
                return this.approved ? DeviceSignInStep.Approved : DeviceSignInStep.Pending;
            case LoginStatus.Approved:
                if (!answer.token || !answer.device_agent_id) {
                    throw new DeviceLoginApiError(0, "invalid_answer", "The dashboard approved the sign-in without "
                        + "a device token. Update Pinggy and try again.");
                }
                this.approved = answer;
                return DeviceSignInStep.Approved;
            default:
                throw new DeviceLoginApiError(0, "invalid_answer",
                    "The dashboard sent an answer this Pinggy cannot use. Update Pinggy and try again.");
        }
    }
}

/** True for a wrong emailed or authenticator code with attempts left. */
export function isWrongSignInCode(err: unknown): boolean {
    return err instanceof DeviceLoginApiError && err.errorType === LoginErrorType.InvalidCode;
}

/**
 * True when the sign-in goes on after a failed `submitCode` or `submitMfa`: a wrong code with attempts left, the
 * dashboard out of reach, or a server error. The poll keeps running, so ask for the code again.
 */
export function canSubmitSignInCodeAgain(err: unknown): boolean {
    if (isWrongSignInCode(err)) {
        return true;
    }
    return err instanceof DeviceLoginApiError
        && (err.errorType === UNREACHABLE_ERROR_TYPE || err.status >= FIRST_SERVER_ERROR_STATUS);
}

/** A dashboard refusal passes through. A failed fetch becomes an error that names the dashboard. */
async function callDashboard<T>(manage: string | undefined, call: () => Promise<T>): Promise<T> {
    try {
        return await call();
    } catch (err) {
        if (err instanceof DeviceLoginApiError) {
            throw err;
        }
        // fetch puts the reason, such as ENOTFOUND, in `cause`.
        const cause = (err as { cause?: unknown } | null)?.cause;
        const causeText = cause instanceof Error ? `: ${cause.message}` : "";
        const detail = err instanceof Error ? `${err.message}${causeText}` : String(err);
        throw new DeviceLoginApiError(0, UNREACHABLE_ERROR_TYPE,
            `Could not reach the dashboard at ${buildDashboardHttpUrl(manage)} (${detail}).`);
    }
}

function sleepUnlessAborted(millis: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
        if (signal.aborted) {
            resolve();
            return;
        }
        const onAbort = () => {
            clearTimeout(timer);
            resolve();
        };
        const timer = setTimeout(() => {
            signal.removeEventListener("abort", onAbort);
            resolve();
        }, millis);
        signal.addEventListener("abort", onAbort, { once: true });
    });
}
