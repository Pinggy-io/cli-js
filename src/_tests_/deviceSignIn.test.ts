import { describe, test, expect } from '@jest/globals';

import {
    DeviceSignIn, DeviceSignInDependencies, DeviceSignInStep, canSubmitSignInCodeAgain, isWrongSignInCode,
} from '../devices/login/deviceSignIn.js';
import { DeviceLoginApi, DeviceLoginApiError, LoginStartRequest } from '../devices/login/loginApi.js';
import { LoginAnswer, LoginStarted } from '../devices/login/login_schema.js';
import { DeviceIdentity } from '../devices/deviceIdentity.js';

/**
 * The sign-in a program with its own screen drives: a typed code, an authenticator code, the emailed link
 * collected by the poll, and what `finish` saves. The dashboard and device.json are fakes.
 */

const EMAIL = 'asha@example.com';
const DEVICE_CODE = 'd'.repeat(43);
const DEVICE_TOKEN = 'pga_0123456789abcdef0123456789abcdef';
const DEVICE_AGENT_ID = '0a7d0000-0000-4000-8000-000000000001';
const MATCH_CODE = 'KQD-WMT';
const STARTED: LoginStarted = {
    device_code: DEVICE_CODE, match_code: MATCH_CODE, expires_in_seconds: 600, poll_interval_seconds: 3,
};
const APPROVED: LoginAnswer = {
    status: 'approved', token: DEVICE_TOKEN, device_agent_id: DEVICE_AGENT_ID, device_name: 'asha-mbp',
    open_url: 'https://dashboard.pinggy.io/pinggy-devices/open#token=x',
};
const WRONG_CODE = new DeviceLoginApiError(400, 'device_login_invalid_code', 'Wrong code. 4 attempts left.');
const EXPIRED = new DeviceLoginApiError(410, 'device_login_expired', 'This sign-in has expired.');

type Scripted = LoginAnswer | Error;

function answer(queue: Scripted[]): Promise<LoginAnswer> {
    const item = queue.shift() ?? { status: 'pending' as const };
    return item instanceof Error ? Promise.reject(item) : Promise.resolve(item);
}

function fakeDependencies(script: {
    started?: LoginStarted; verifyCode?: Scripted[]; verifyMfa?: Scripted[]; poll?: Scripted[];
}) {
    const calls = { start: [] as LoginStartRequest[], manage: [] as (string | undefined)[], polls: 0 };
    const written: DeviceIdentity[] = [];
    const api: DeviceLoginApi = {
        start: (request) => {
            calls.start.push(request);
            return Promise.resolve(script.started ?? STARTED);
        },
        verifyCode: () => answer(script.verifyCode ?? []),
        verifyMfa: () => answer(script.verifyMfa ?? []),
        poll: () => {
            calls.polls++;
            return answer(script.poll ?? []);
        },
    };
    const dependencies: DeviceSignInDependencies = {
        createApi: (manage) => {
            calls.manage.push(manage);
            return api;
        },
        writeIdentity: (identity) => written.push(identity),
        sleep: () => Promise.resolve(),
        agentVersion: () => '0.9.0',
    };
    return { dependencies, calls, written };
}

describe('DeviceSignIn', () => {
    test('start sends the email and the machine, and keeps the match code', async () => {
        const fake = fakeDependencies({});
        const signIn = await DeviceSignIn.start({ email: ` ${EMAIL} `, manage: 'dashboard.t.pinggy.io' },
            fake.dependencies);

        expect(fake.calls.manage).toEqual(['dashboard.t.pinggy.io']);
        expect(fake.calls.start[0]).toMatchObject({ email: EMAIL, client_token: 'pinggy-cli-1', agent_version: '0.9.0' });
        expect(signIn.matchCode).toBe(MATCH_CODE);
        expect(signIn.server).toBe('dashboard.t.pinggy.io');
    });

    test('the app login rides with start, and appSignIn says whether the approval signs it in', async () => {
        const fake = fakeDependencies({ started: { ...STARTED, app_sign_in: true } });
        const signIn = await DeviceSignIn.start({ email: EMAIL, appDeviceCode: 'app-device-code' }, fake.dependencies);

        expect(fake.calls.start[0].app_device_code).toBe('app-device-code');
        expect(signIn.appSignIn).toBe(true);
    });

    test('without an app login nothing extra is sent, and a dashboard that does not answer means no', async () => {
        const fake = fakeDependencies({});
        const signIn = await DeviceSignIn.start({ email: EMAIL }, fake.dependencies);

        expect(fake.calls.start[0]).not.toHaveProperty('app_device_code');
        expect(signIn.appSignIn).toBe(false);

        const refused = fakeDependencies({ started: { ...STARTED, app_sign_in: false } });
        const notLinked = await DeviceSignIn.start({ email: EMAIL, appDeviceCode: 'app-device-code' },
            refused.dependencies);
        expect(notLinked.appSignIn).toBe(false);
    });

    test('an empty email stops before the dashboard', async () => {
        const fake = fakeDependencies({});
        await expect(DeviceSignIn.start({ email: '  ' }, fake.dependencies)).rejects.toThrow('An email is required.');
        expect(fake.calls.start).toHaveLength(0);
    });

    test('a wrong code throws a refusal the caller can ask again on', async () => {
        const fake = fakeDependencies({ verifyCode: [WRONG_CODE, APPROVED] });
        const signIn = await DeviceSignIn.start({ email: EMAIL }, fake.dependencies);

        const wrong = await signIn.submitCode('111111').catch((err) => err);
        expect(isWrongSignInCode(wrong)).toBe(true);
        expect(await signIn.submitCode('123456')).toBe(DeviceSignInStep.Approved);
        expect(signIn.isApproved).toBe(true);
    });

    test('a dropped connection or a server error lets the user submit the code again', async () => {
        const fake = fakeDependencies({
            verifyCode: [new TypeError('fetch failed'), new DeviceLoginApiError(502, 'bad_gateway', 'Bad gateway'),
                APPROVED],
        });
        const signIn = await DeviceSignIn.start({ email: EMAIL }, fake.dependencies);

        const unreachable = await signIn.submitCode('123456').catch((err) => err);
        expect(canSubmitSignInCodeAgain(unreachable)).toBe(true);
        expect(isWrongSignInCode(unreachable)).toBe(false);
        expect(canSubmitSignInCodeAgain(await signIn.submitCode('123456').catch((err) => err))).toBe(true);
        expect(await signIn.submitCode('123456')).toBe(DeviceSignInStep.Approved);
    });

    test('a wrong code can be submitted again, an expired sign-in cannot', () => {
        expect(canSubmitSignInCodeAgain(WRONG_CODE)).toBe(true);
        expect(canSubmitSignInCodeAgain(EXPIRED)).toBe(false);
        expect(canSubmitSignInCodeAgain(new Error('other'))).toBe(false);
    });

    test('an account with MFA asks for the authenticator code', async () => {
        const fake = fakeDependencies({ verifyCode: [{ status: 'mfa_required' }], verifyMfa: [APPROVED] });
        const signIn = await DeviceSignIn.start({ email: EMAIL }, fake.dependencies);

        expect(await signIn.submitCode('123456')).toBe(DeviceSignInStep.Mfa);
        expect(await signIn.submitMfa('654321')).toBe(DeviceSignInStep.Approved);
    });

    test('the poll collects an approval from the emailed link', async () => {
        const fake = fakeDependencies({ poll: [{ status: 'pending' }, APPROVED] });
        const signIn = await DeviceSignIn.start({ email: EMAIL }, fake.dependencies);

        expect(await signIn.waitForApproval()).toBe(true);
        expect(fake.calls.polls).toBe(2);
    });

    test('the poll retries a server error and stops on a refusal', async () => {
        const serverError = new DeviceLoginApiError(502, 'http_502', 'The dashboard answered HTTP 502.');
        const fake = fakeDependencies({ poll: [serverError, EXPIRED] });
        const signIn = await DeviceSignIn.start({ email: EMAIL }, fake.dependencies);

        await expect(signIn.waitForApproval()).rejects.toBe(EXPIRED);
        expect(fake.calls.polls).toBe(2);
    });

    test('cancel ends the poll without an approval', async () => {
        const fake = fakeDependencies({});
        const signIn = await DeviceSignIn.start({ email: EMAIL }, fake.dependencies);
        signIn.cancel();

        expect(await signIn.waitForApproval()).toBe(false);
        expect(() => signIn.finish(true)).toThrow('not approved');
        expect(fake.written).toHaveLength(0);
    });

    test('finish writes device.json with the file access answer and returns no token', async () => {
        const fake = fakeDependencies({ verifyCode: [APPROVED] });
        const signIn = await DeviceSignIn.start({ email: EMAIL, manage: 'dashboard.t.pinggy.io' }, fake.dependencies);
        await signIn.submitCode('123456');

        const result = signIn.finish(false);

        expect(fake.written).toEqual([{
            device_agent_id: DEVICE_AGENT_ID, token: DEVICE_TOKEN, server: 'dashboard.t.pinggy.io',
            enrolled_at: null, file_manager: false,
        }]);
        expect(JSON.stringify(result)).not.toContain(DEVICE_TOKEN);
        expect(result.deviceAgentId).toBe(DEVICE_AGENT_ID);
    });
});
