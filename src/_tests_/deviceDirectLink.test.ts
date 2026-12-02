import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import { makeZip } from 'client-zip';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import yauzl from 'yauzl';
import type { DataChannel, PeerConnection } from 'node-datachannel';

import {
    DirectCandidateEvent, ERROR_DIRECT_LINK_DISABLED, ERROR_DIRECT_LINK_LIMIT, OP_CANDIDATE, OP_OFFER,
    CHANNEL_DIRECT, DirectOfferAnswer,
} from '../devices/directLink/direct_schema.js';
import { DirectLinkHandler } from '../devices/directLink/directLinkHandler.js';
import { DirectLinks, libraryIceServers } from '../devices/directLink/directLinks.js';
import { DirectLinkLibrary, loadDirectLinkLibrary } from '../devices/directLink/directLinkRuntime.js';
import { Envelope, event, request } from '../devices/envelope.js';
import { FileDownloadAnswer, FileUploadAnswer, OP_DOWNLOAD, OP_UPLOAD } from '../devices/files/file_schema.js';
import { ACK_EVERY_BYTES, PIECE_BYTES } from '../devices/files/fileTransferChannel.js';
import { TransferHarness, WINDOW_BYTES, endAllTransfers, transferHandler } from './helpers/transferHandler.js';

/**
 * Direct links with the real library: 2 node-datachannel peers in 1 process, no STUN. The agent's side is the real
 * `DirectLinks` and file handler; the other plays the tab. Offer, answer, candidates, then 10 MB each way on 1 link.
 */

const MEBIBYTE = 1024 * 1024;
const TEN_MEGABYTES = 10 * MEBIBYTE;
const LINK_ID = 'dl-3f2c9d1e-7a4b-4c8e-9f0a-1b2c3d4e5f6a';
const library = loadDirectLinkLibrary();
const libraryTest = library ? test : test.skip;

let workDir: string;
let links: DirectLinks;
let files: TransferHarness;
let tabPeer: PeerConnection | null = null;
let agentCandidates: DirectCandidateEvent[];
let onAgentCandidate: ((candidate: DirectCandidateEvent) => void) | null;

function sha256(data: Buffer): string {
    return crypto.createHash('sha256').update(data).digest('hex');
}

/** The tab's side: 1 connection, its offer answered by the agent's links, candidates both ways. */
async function connectTab(lib: DirectLinkLibrary, firstLabel: string): Promise<DataChannel> {
    const peer = new lib.PeerConnection('tab', { iceServers: [] });
    tabPeer = peer;
    peer.onLocalCandidate((candidate, mid) => links.candidate({
        direct_link_id: LINK_ID, candidate: candidate.replace(/^a=/, ''), sdp_mid: mid,
    }));
    const offer = new Promise<string>((resolve) => peer.onLocalDescription((sdp, type) => {
        if (type === 'offer') {
            resolve(sdp);
        }
    }));
    const channel = peer.createDataChannel(firstLabel);
    const answer = await links.offer({ direct_link_id: LINK_ID, sdp: await offer, ice_servers: [] }, 8);
    if ('error' in answer) {
        throw new Error(`Expected an answer, got ${JSON.stringify(answer)}`);
    }
    setAnswer(peer, answer.sdp);
    await new Promise<void>((resolve) => channel.onOpen(resolve));
    return channel;
}

/**
 * The tab sets the agent's answer, then adds the agent's candidates: those that came before it, held, then each as it
 * comes. The library refuses a candidate before the answer.
 */
function setAnswer(peer: PeerConnection, sdp: string): void {
    peer.setRemoteDescription(sdp, 'answer');
    onAgentCandidate = (candidate) => {
        if ('candidate' in candidate) {
            peer.addRemoteCandidate(candidate.candidate, candidate.sdp_mid);
        }
    };
    agentCandidates.forEach((candidate) => onAgentCandidate!(candidate));
}

/** A channel on the tab's existing connection. */
async function openTabChannel(label: string): Promise<DataChannel> {
    const channel = tabPeer!.createDataChannel(label);
    await new Promise<void>((resolve) => channel.onOpen(resolve));
    return channel;
}

/** The tab's download: writes each piece, acks every 1 MB, and closes the channel on `done`. */
function receiveDownload(channel: DataChannel): Promise<{ zip: Buffer; done: Record<string, unknown> }> {
    return new Promise((resolve, reject) => {
        const pieces: Buffer[] = [];
        let received = 0;
        let acked = 0;
        channel.onMessage((message) => {
            if (typeof message !== 'string') {
                const piece = Buffer.from(message as Buffer);
                pieces.push(piece);
                received += piece.length;
                if (received - acked >= ACK_EVERY_BYTES) {
                    acked = received;
                    channel.sendMessage(JSON.stringify({ ack_bytes: received }));
                }
                return;
            }
            const parsed = JSON.parse(message) as Record<string, unknown>;
            if ('error' in parsed) {
                reject(new Error(JSON.stringify(parsed)));
            } else if ('done' in parsed) {
                channel.sendMessage(JSON.stringify({ ack_bytes: received }));
                channel.close();
                resolve({ zip: Buffer.concat(pieces), done: parsed.done as Record<string, unknown> });
            }
        });
    });
}

/** The tab's upload: 16 KB pieces within the window, then waits for `done`. */
function sendUpload(channel: DataChannel, zip: Buffer): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
        let sent = 0;
        let acked = 0;
        const pump = () => {
            while (sent < zip.length && sent - acked + PIECE_BYTES <= WINDOW_BYTES) {
                const piece = zip.subarray(sent, Math.min(zip.length, sent + PIECE_BYTES));
                channel.sendMessageBinary(piece);
                sent += piece.length;
            }
        };
        channel.onMessage((message) => {
            const parsed = JSON.parse(String(message)) as Record<string, unknown>;
            if (typeof parsed.ack_bytes === 'number') {
                acked = parsed.ack_bytes;
                pump();
            } else if ('error' in parsed) {
                reject(new Error(JSON.stringify(parsed)));
            } else if ('done' in parsed) {
                resolve(parsed.done as Record<string, unknown>);
            }
        });
        pump();
    });
}

function entryBytes(zip: Buffer, name: string): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        yauzl.fromBuffer(zip, { lazyEntries: true }, (openError, zipFile) => {
            if (openError) {
                reject(openError);
                return;
            }
            zipFile.on('entry', (entry: yauzl.Entry) => {
                if (entry.fileName !== name) {
                    zipFile.readEntry();
                    return;
                }
                zipFile.openReadStream(entry, (streamError, stream) => {
                    if (streamError) {
                        reject(streamError);
                        return;
                    }
                    const pieces: Buffer[] = [];
                    stream.on('data', (piece: Buffer) => pieces.push(piece));
                    stream.on('end', () => resolve(Buffer.concat(pieces)));
                });
            });
            zipFile.on('end', () => reject(new Error(`No entry ${name}`)));
            zipFile.readEntry();
        });
    });
}

beforeEach(() => {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pinggy-direct-link-'));
    agentCandidates = [];
    onAgentCandidate = null;
    files = transferHandler();
    links = new DirectLinks({
        library: loadDirectLinkLibrary,
        sendCandidate: (candidate) => {
            agentCandidates.push(candidate);
            onAgentCandidate?.(candidate);
        },
        bindChannel: (label, port) => files.handler.bindTransferChannel(label, port),
    });
});

afterEach(() => {
    endAllTransfers();
    tabPeer?.close();
    tabPeer = null;
    links.closeAll();
    fs.rmSync(workDir, { recursive: true, force: true });
});

describe('2 peers in 1 process', () => {
    libraryTest('10 MB down and 10 MB up on 1 link, every byte the same', async () => {
        const source = crypto.randomBytes(TEN_MEGABYTES);
        const sourcePath = path.join(workDir, 'down.bin');
        fs.writeFileSync(sourcePath, source);

        const download = await files.ask<FileDownloadAnswer>(OP_DOWNLOAD, { paths: [sourcePath] });
        if ('error' in download) {
            throw new Error(JSON.stringify(download));
        }
        const downloadChannel = await connectTab(library!, download.transfer_id);
        const { zip, done } = await receiveDownload(downloadChannel);
        expect(done.bytes).toBe(zip.length);
        expect(sha256(await entryBytes(zip, 'down.bin'))).toBe(sha256(source));
        expect(agentCandidates.some((candidate) => 'candidate' in candidate
            && candidate.candidate.startsWith('candidate:'))).toBe(true);

        const upBytes = crypto.randomBytes(TEN_MEGABYTES);
        const upZip = Buffer.from(await new Response(makeZip([
            { name: 'up.bin', input: upBytes, lastModified: new Date() },
        ])).arrayBuffer());
        const target = path.join(workDir, 'up.bin');
        const upload = await files.ask<FileUploadAnswer>(OP_UPLOAD, {
            path: target, kind: 'file', bytes: upBytes.length, zip_bytes: upZip.length,
        });
        if ('error' in upload) {
            throw new Error(JSON.stringify(upload));
        }
        // The same link: no new offer.
        const uploadChannel = await openTabChannel(upload.transfer_id);
        const uploadDone = await sendUpload(uploadChannel, upZip);
        expect(uploadDone).toEqual({ path: target, skipped_count: 0, skipped: [] });
        expect(sha256(fs.readFileSync(target))).toBe(sha256(upBytes));
        expect(links.size).toBe(1);
    }, 60_000);

    libraryTest('a channel whose label names no transfer is closed at once', async () => {
        const download = await files.ask<FileDownloadAnswer>(OP_DOWNLOAD, {
            paths: [(() => {
                const target = path.join(workDir, 'a.txt');
                fs.writeFileSync(target, 'a');
                return target;
            })()],
        });
        if ('error' in download) {
            throw new Error(JSON.stringify(download));
        }
        await connectTab(library!, download.transfer_id);
        const stranger = tabPeer!.createDataChannel('ft-not-a-transfer');
        await new Promise<void>((resolve) => stranger.onClosed(resolve));
    }, 30_000);
});

describe('the direct channel', () => {
    function handlerWith(maxLinks: number, enabled = true): { handler: DirectLinkHandler; sent: Envelope[] } {
        const sent: Envelope[] = [];
        const handler = new DirectLinkHandler({ send: (frame) => sent.push(frame), links });
        handler.configure(enabled, maxLinks);
        return { handler, sent };
    }

    async function offerThrough(handler: DirectLinkHandler, sent: Envelope[], sdp: string): Promise<unknown> {
        const envelope = request(CHANNEL_DIRECT, OP_OFFER, { direct_link_id: LINK_ID, sdp, ice_servers: [] });
        await handler.handle(envelope);
        return sent.find((frame) => frame.id === envelope.id)?.payload;
    }

    test('off in the last welcome: every offer answers direct_link_disabled', async () => {
        const { handler, sent } = handlerWith(8, false);
        expect(await offerThrough(handler, sent, 'v=0\r\n')).toEqual({
            error: { code: ERROR_DIRECT_LINK_DISABLED, message: expect.any(String) },
        });
    });

    libraryTest('past direct_max_links: direct_link_limit', async () => {
        const { handler, sent } = handlerWith(0);
        expect(await offerThrough(handler, sent, 'v=0\r\n')).toEqual({
            error: { code: ERROR_DIRECT_LINK_LIMIT, message: 'The dashboard allows no direct links to this device.' },
        });
    });

    libraryTest('candidates that arrive before the offer wait for it', async () => {
        const { handler, sent } = handlerWith(8);
        const peer = new library!.PeerConnection('tab', { iceServers: [] });
        tabPeer = peer;
        const offer = new Promise<string>((resolve) => peer.onLocalDescription((sdp, type) => {
            if (type === 'offer') {
                resolve(sdp);
            }
        }));
        const held: Envelope[] = [];
        peer.onLocalCandidate((candidate, mid) => held.push(event(CHANNEL_DIRECT, OP_CANDIDATE, {
            direct_link_id: LINK_ID, candidate: candidate.replace(/^a=/, ''), sdp_mid: mid,
        })));
        const channel = peer.createDataChannel('ft-any');
        const sdp = await offer;
        await new Promise((resolve) => setTimeout(resolve, 200));
        for (const candidate of held) {
            await handler.handle(candidate);
        }
        const answer = await offerThrough(handler, sent, sdp) as DirectOfferAnswer;
        setAnswer(peer, answer.sdp);
        // The link connects: the agent refuses the unknown label, which shows the channel reached it.
        await new Promise<void>((resolve) => channel.onClosed(resolve));
    }, 30_000);
});

describe('the server list in the library\'s form', () => {
    test('TURN as an object, so a username with : stays whole; STUN as its URL', () => {
        expect(libraryIceServers([
            { urls: ['stun:stun.l.google.com:19302'] },
            {
                urls: ['turn:turn.example.com:3478?transport=udp', 'turn:turn.example.com?transport=tcp',
                    'turns:turn.example.com:5349?transport=tcp', 'turn:[2001:db8::1]:3478'],
                username: '1764486400:dl-3f2c', credential: 'q7bX1v9kR2mT4pL8wN3sZ6yC0eA=',
            },
        ])).toEqual([
            'stun:stun.l.google.com:19302',
            { hostname: 'turn.example.com', port: 3478, username: '1764486400:dl-3f2c',
                password: 'q7bX1v9kR2mT4pL8wN3sZ6yC0eA=', relayType: 'TurnUdp' },
            { hostname: 'turn.example.com', port: 3478, username: '1764486400:dl-3f2c',
                password: 'q7bX1v9kR2mT4pL8wN3sZ6yC0eA=', relayType: 'TurnTcp' },
            { hostname: 'turn.example.com', port: 5349, username: '1764486400:dl-3f2c',
                password: 'q7bX1v9kR2mT4pL8wN3sZ6yC0eA=', relayType: 'TurnTls' },
            { hostname: '2001:db8::1', port: 3478, username: '1764486400:dl-3f2c',
                password: 'q7bX1v9kR2mT4pL8wN3sZ6yC0eA=', relayType: 'TurnUdp' },
        ]);
    });

    test('a TURN server without its login, or a URL that does not parse, is left out', () => {
        expect(libraryIceServers([
            { urls: 'turn:turn.example.com:3478' }, { urls: ['http://example.com', 'stun:'] },
        ])).toEqual([]);
    });
});
