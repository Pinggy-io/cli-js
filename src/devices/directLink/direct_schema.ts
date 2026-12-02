import { z } from "zod";

/**
 * Frames and payloads for the `direct` channel: the setup messages of a direct link, 1 WebRTC connection between a
 * browser tab and this device. The bytes of a download or an upload travel on a data channel of that link, never
 * through the dashboard.
 *
 * - `offer`: a request. The tab's offer, and the servers the dashboard gave the tab. The answer is the agent's own
 *   description.
 * - `candidate`: an event, both ways, never answered. 1 network address of 1 side, or the end of them.
 *
 * `direct_link_id` names the link. The dashboard makes it at `direct/open`, which never reaches the agent, and routes
 * each setup message by it. Nothing on the agent uses it once the link is up.
 */
export const CHANNEL_DIRECT = "direct";

export const OP_OFFER = "offer";
export const OP_CANDIDATE = "candidate";

export const ERROR_INVALID_PAYLOAD = "invalid_payload";
export const ERROR_UNSUPPORTED_OP = "unsupported_op";
/** The last `welcome` did not say `direct_link_enabled: true`, or the library did not load here. */
export const ERROR_DIRECT_LINK_DISABLED = "direct_link_disabled";
/** The device holds as many links as the last `welcome`'s `direct_max_links` allows. */
export const ERROR_DIRECT_LINK_LIMIT = "direct_link_limit";
/** The library refused the offer, or wrote no answer in time. */
export const ERROR_DIRECT_LINK_FAILED = "direct_link_failed";

/** The dashboard's own caps on what it forwards. */
export const MAX_SDP_BYTES = 16 * 1024;
export const MAX_CANDIDATE_BYTES = 1024;
const MAX_DIRECT_LINK_ID_LENGTH = 128;
const MAX_SDP_MID_LENGTH = 64;
const MAX_ICE_SERVERS = 16;
const MAX_ICE_URLS = 16;
const MAX_ICE_TEXT_LENGTH = 1024;

const IceTextSchema = z.string().min(1).max(MAX_ICE_TEXT_LENGTH);

/** 1 server as a browser's `RTCIceServer` takes it. The agent turns it into the library's form. */
export const IceServerSchema = z.object({
    urls: z.union([IceTextSchema, z.array(IceTextSchema).min(1).max(MAX_ICE_URLS)]),
    username: IceTextSchema.optional(),
    credential: IceTextSchema.optional(),
});

export type BrowserIceServer = z.infer<typeof IceServerSchema>;

const DirectLinkIdSchema = z.string().min(1).max(MAX_DIRECT_LINK_ID_LENGTH);

/** Not strict, so the dashboard can add fields. */
export const DirectOfferSchema = z.object({
    direct_link_id: DirectLinkIdSchema,
    sdp: z.string().min(1).max(MAX_SDP_BYTES),
    ice_servers: z.array(IceServerSchema).max(MAX_ICE_SERVERS),
});

export type DirectOffer = z.infer<typeof DirectOfferSchema>;

/** 1 address, or `end_of_candidates: true` as the last from that side. Not strict. */
export const DirectCandidateSchema = z.object({
    direct_link_id: DirectLinkIdSchema,
    candidate: z.string().min(1).max(MAX_CANDIDATE_BYTES).optional(),
    sdp_mid: z.string().max(MAX_SDP_MID_LENGTH).optional(),
    end_of_candidates: z.boolean().optional(),
});

export type DirectCandidate = z.infer<typeof DirectCandidateSchema>;

export interface DirectOfferAnswer {
    sdp: string;
}

export interface DirectError {
    error: { code: string; message: string };
}

export type DirectOfferResult = DirectOfferAnswer | DirectError;

/** The `direct/candidate` events this side sends: 1 address, or the end of them. */
export type DirectCandidateEvent =
    | { direct_link_id: string; candidate: string; sdp_mid: string }
    | { direct_link_id: string; end_of_candidates: true };

export function directError(code: string, message: string): DirectError {
    return { error: { code, message } };
}
