import type { DataChannel, DescriptionType, IceServer, PeerConnection, RelayType } from "node-datachannel";
import { logger } from "../../logger.js";
import { TransferChannelPort, dataChannelPort } from "../files/fileTransferChannel.js";
import {
    BrowserIceServer, DirectCandidate, DirectCandidateEvent, DirectOffer, DirectOfferResult,
    ERROR_DIRECT_LINK_DISABLED, ERROR_DIRECT_LINK_FAILED, ERROR_DIRECT_LINK_LIMIT, ERROR_INVALID_PAYLOAD,
    directError,
} from "./direct_schema.js";
import { DirectLinkLibrary } from "./directLinkRuntime.js";

/**
 * The direct links this agent holds, by `direct_link_id`: 1 WebRTC connection per browser tab and device, reused by
 * every transfer of that tab (decision 3 of the transfer plan).
 *
 * - An offer makes a link with the servers the dashboard sent, and answers with the description the library writes.
 *   The library writes that answer on its own (auto negotiation), and finds this side's addresses, each sent as a
 *   `direct/candidate` event, then 1 with `end_of_candidates`.
 * - The tab's candidates can reach the agent before its offer: the dashboard routes them apart. They wait, up to
 *   {@link MAX_HELD_CANDIDATES} per link for {@link HELD_CANDIDATES_MILLIS}, and apply once the offer makes the link.
 * - Past `direct_max_links` from the last `welcome`, an offer answers `direct_link_limit`.
 * - Each new data channel goes to `bindChannel` by its label, the `transfer_id` of an approved transfer. A label that
 *   names none closes the channel at once.
 * - A link closes {@link IDLE_CLOSE_MILLIS} after its last channel closes, or after it opened with none, and at once
 *   when the connection fails.
 * - The agent's socket dropping closes no link: the bytes do not use it. Candidates sent while it is down are lost, so
 *   a link still setting up then fails, and the tab sets up a new one.
 *
 * No log line holds an SDP, a candidate, an address or a TURN credential.
 */

export const IDLE_CLOSE_MILLIS = 60_000;
/** The library writes its answer in milliseconds. A link with no answer by then failed. */
const ANSWER_TIMEOUT_MILLIS = 10_000;
const MAX_HELD_CANDIDATES = 64;
const HELD_CANDIDATES_MILLIS = 30_000;
/** Links with candidates held and no offer yet. More are dropped. */
const MAX_LINKS_HELD = 16;
const PEER_NAME = "pinggy-direct";
const LOCAL_CANDIDATE_PREFIX = "a=";
const DEFAULT_SDP_MID = "0";
const STATE_FAILED = "failed";
const STATE_CLOSED = "closed";
const GATHERING_COMPLETE = "complete";
const DESCRIPTION_ANSWER: DescriptionType = "answer";
const DESCRIPTION_OFFER: DescriptionType = "offer";

const SCHEME_TURNS = "turns";
const SCHEME_STUN = "stun";
const SCHEME_STUNS = "stuns";
const DEFAULT_TURN_PORT = 3478;
const DEFAULT_TURNS_PORT = 5349;
const TRANSPORT_TCP = "tcp";
const RELAY_UDP: RelayType = "TurnUdp";
const RELAY_TCP: RelayType = "TurnTcp";
const RELAY_TLS: RelayType = "TurnTls";
/** `turn:host:port?transport=udp`, `turns:[::1]:5349`. */
const ICE_URL = /^(stuns?|turns?):(\[[^\]]+\]|[^:?\[\]]+)(?::(\d{1,5}))?(?:\?transport=(udp|tcp))?$/i;

export interface DirectLinksDependencies {
    /** Null where the library does not load. */
    library(): DirectLinkLibrary | null;
    /** A `direct/candidate` event, on whichever socket is live, or nowhere. */
    sendCandidate(candidate: DirectCandidateEvent): void;
    /** The file transfers: true when the label names 1 waiting for its channel, which now holds it. */
    bindChannel(label: string, port: TransferChannelPort): boolean;
    idleCloseMillis?: number;
}

interface DirectLink {
    id: string;
    peer: PeerConnection;
    /** The transfers' channels open on it. The library tells a channel nothing once its connection closes. */
    channels: Set<TransferChannelPort>;
    idleTimer: ReturnType<typeof setTimeout> | null;
    closed: boolean;
}

interface HeldCandidates {
    candidates: DirectCandidate[];
    timer: ReturnType<typeof setTimeout>;
}

export class DirectLinks {
    private readonly links = new Map<string, DirectLink>();
    private readonly held = new Map<string, HeldCandidates>();
    private libraryUsed = false;

    constructor(private readonly dependencies: DirectLinksDependencies) {}

    /** The links held now. */
    get size(): number {
        return this.links.size;
    }

    /** Makes the link and answers with its description. Never throws. */
    async offer(offer: DirectOffer, maxLinks: number): Promise<DirectOfferResult> {
        const library = this.dependencies.library();
        if (library === null) {
            return directError(ERROR_DIRECT_LINK_DISABLED, "This device cannot load the direct link library.");
        }
        if (this.links.has(offer.direct_link_id)) {
            return directError(ERROR_INVALID_PAYLOAD, "This direct link is set up already.");
        }
        if (this.links.size >= maxLinks) {
            return directError(ERROR_DIRECT_LINK_LIMIT, linkLimitMessage(maxLinks));
        }
        let link: DirectLink;
        try {
            this.libraryUsed = true;
            link = this.newLink(offer, library);
        } catch {
            return directError(ERROR_DIRECT_LINK_FAILED, "The direct link could not be set up.");
        }
        return this.answerFor(link, offer.sdp);
    }

    /** The tab's address, or the end of them. Held when its link has no offer yet. Never throws. */
    candidate(candidate: DirectCandidate): void {
        const link = this.links.get(candidate.direct_link_id);
        if (link) {
            addRemoteCandidate(link, candidate);
            return;
        }
        this.hold(candidate);
    }

    /** Closes every link: the agent run ended. Lets the library's threads go, so the process can exit. */
    closeAll(): void {
        for (const held of this.held.values()) {
            clearTimeout(held.timer);
        }
        this.held.clear();
        for (const link of [...this.links.values()]) {
            this.close(link);
        }
        if (this.libraryUsed) {
            this.libraryUsed = false;
            this.dependencies.library()?.cleanup();
        }
    }

    private newLink(offer: DirectOffer, library: DirectLinkLibrary): DirectLink {
        const peer = new library.PeerConnection(PEER_NAME, { iceServers: libraryIceServers(offer.ice_servers) });
        const link: DirectLink = { id: offer.direct_link_id, peer, channels: new Set(), idleTimer: null, closed: false };
        this.links.set(link.id, link);
        peer.onLocalCandidate((candidate, mid) => this.dependencies.sendCandidate({
            direct_link_id: link.id, candidate: withoutPrefix(candidate), sdp_mid: mid,
        }));
        peer.onGatheringStateChange((state) => {
            if (state === GATHERING_COMPLETE) {
                this.dependencies.sendCandidate({ direct_link_id: link.id, end_of_candidates: true });
            }
        });
        peer.onStateChange((state) => {
            if (state === STATE_FAILED || state === STATE_CLOSED) {
                this.close(link);
            }
        });
        peer.onDataChannel((channel) => this.channelArrived(link, channel));
        this.armIdleClose(link);
        logger.debug("Device agent direct link opened", { links: this.links.size });
        return link;
    }

    /** Sets the offer, applies the candidates held for it, and waits for the library's answer. */
    private answerFor(link: DirectLink, sdp: string): Promise<DirectOfferResult> {
        return new Promise((resolve) => {
            const timer = setTimeout(() => {
                this.close(link);
                resolve(directError(ERROR_DIRECT_LINK_FAILED, "The device wrote no answer to the offer in time."));
            }, ANSWER_TIMEOUT_MILLIS);
            link.peer.onLocalDescription((answerSdp, type) => {
                if (type.toLowerCase() === DESCRIPTION_ANSWER) {
                    clearTimeout(timer);
                    resolve({ sdp: answerSdp });
                }
            });
            try {
                link.peer.setRemoteDescription(sdp, DESCRIPTION_OFFER);
            } catch {
                clearTimeout(timer);
                this.close(link);
                resolve(directError(ERROR_INVALID_PAYLOAD, "The offer could not be read."));
                return;
            }
            this.applyHeld(link);
        });
    }

    private channelArrived(link: DirectLink, channel: DataChannel): void {
        const port = dataChannelPort(channel);
        if (link.closed || !this.dependencies.bindChannel(channel.getLabel(), port)) {
            port.close();
            return;
        }
        link.channels.add(port);
        this.clearIdleClose(link);
        port.onClosed(() => {
            link.channels.delete(port);
            if (link.channels.size === 0 && !link.closed) {
                this.armIdleClose(link);
            }
        });
    }

    private armIdleClose(link: DirectLink): void {
        this.clearIdleClose(link);
        link.idleTimer = setTimeout(() => this.close(link),
            this.dependencies.idleCloseMillis ?? IDLE_CLOSE_MILLIS);
    }

    private clearIdleClose(link: DirectLink): void {
        if (link.idleTimer) {
            clearTimeout(link.idleTimer);
            link.idleTimer = null;
        }
    }

    /** Closing the connection closes its channels: each running transfer ends as cancelled. */
    private close(link: DirectLink): void {
        if (link.closed) {
            return;
        }
        link.closed = true;
        this.clearIdleClose(link);
        this.links.delete(link.id);
        // Closed here, since the library stops calling a channel's callbacks once its connection is gone.
        [...link.channels].forEach((port) => port.close());
        try {
            link.peer.close();
        } catch {
            // Closed already by the library.
        }
        logger.debug("Device agent direct link closed", { links: this.links.size });
    }

    private hold(candidate: DirectCandidate): void {
        const id = candidate.direct_link_id;
        let held = this.held.get(id);
        if (!held) {
            if (this.held.size >= MAX_LINKS_HELD) {
                return;
            }
            const timer = setTimeout(() => this.held.delete(id), HELD_CANDIDATES_MILLIS);
            held = { candidates: [], timer };
            this.held.set(id, held);
        }
        if (held.candidates.length < MAX_HELD_CANDIDATES) {
            held.candidates.push(candidate);
        }
    }

    private applyHeld(link: DirectLink): void {
        const held = this.held.get(link.id);
        if (!held) {
            return;
        }
        clearTimeout(held.timer);
        this.held.delete(link.id);
        held.candidates.forEach((candidate) => addRemoteCandidate(link, candidate));
    }
}

/** A candidate the library refuses, such as an mDNS name it cannot resolve, is left out. The others still connect. */
function addRemoteCandidate(link: DirectLink, candidate: DirectCandidate): void {
    if (link.closed || candidate.candidate === undefined) {
        // `end_of_candidates`: the library takes no such signal, and connects with what it has.
        return;
    }
    try {
        link.peer.addRemoteCandidate(candidate.candidate, candidate.sdp_mid ?? DEFAULT_SDP_MID);
    } catch {
        // Left out.
    }
}

/** The library writes `a=candidate:...`. The browser's `RTCIceCandidate` takes `candidate:...`. */
function withoutPrefix(candidate: string): string {
    return candidate.startsWith(LOCAL_CANDIDATE_PREFIX) ? candidate.slice(LOCAL_CANDIDATE_PREFIX.length) : candidate;
}

function linkLimitMessage(maxLinks: number): string {
    if (maxLinks <= 0) {
        return "The dashboard allows no direct links to this device.";
    }
    const noun = maxLinks === 1 ? "direct link" : "direct links";
    return `The device holds ${maxLinks} ${noun} already. Close a tab on this device and try again.`;
}

/**
 * The browser's server list in the library's form. A TURN server goes as an object: in a URL, the library would cut
 * the username at its first `:`, and the dashboard's usernames are `<expiry>:<direct_link_id>`. A STUN server goes as
 * its URL. A URL that does not parse, or a TURN server without its login, is left out.
 */
export function libraryIceServers(servers: BrowserIceServer[]): (string | IceServer)[] {
    const converted: (string | IceServer)[] = [];
    for (const server of servers) {
        const urls = Array.isArray(server.urls) ? server.urls : [server.urls];
        for (const url of urls) {
            const one = libraryIceServer(url, server.username, server.credential);
            if (one !== null) {
                converted.push(one);
            }
        }
    }
    return converted;
}

function libraryIceServer(url: string, username?: string, credential?: string): string | IceServer | null {
    const match = ICE_URL.exec(url.trim());
    if (!match) {
        return null;
    }
    const scheme = match[1].toLowerCase();
    const host = match[2].replace(/^\[|\]$/g, "");
    if (scheme === SCHEME_STUN || scheme === SCHEME_STUNS) {
        return url.trim();
    }
    if (username === undefined || credential === undefined) {
        return null;
    }
    const secure = scheme === SCHEME_TURNS;
    const port = match[3] ? Number(match[3]) : secure ? DEFAULT_TURNS_PORT : DEFAULT_TURN_PORT;
    let relayType = RELAY_UDP;
    if (secure) {
        relayType = RELAY_TLS;
    } else if (match[4]?.toLowerCase() === TRANSPORT_TCP) {
        relayType = RELAY_TCP;
    }
    return { hostname: host, port, username, password: credential, relayType };
}
