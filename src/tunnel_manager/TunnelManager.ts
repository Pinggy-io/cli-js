/**
 * Manages the lifecycle and state of multiple tunnel instances.
 * Implements the Singleton pattern to ensure only one tunnel manager exists in the application.
 * 
 * @remarks
 * This class provides comprehensive tunnel management capabilities including:
 * - Creation and initialization of tunnels
 * - Starting and stopping tunnels
 * - Managing tunnel configurations and states
 * - Handling additional forwarding rules
 * - Monitoring tunnel status
 * 
 * @sealed
 * @singleton
 */
import { TunnelInstance, LogLevel as SdkLogLevel, type TunnelConfigurationV1, type TunnelUsageType } from "@pinggy/pinggy";
import { logger, getLogLevel } from "../logger.js";
import { attachTunnelLogger, detachTunnelLogger, isTunnelLoggingEnabled } from "../logger/tunnelLogger.js";
import { setNativeLogging } from "../logger/nativeLog.js";
import { maybeRotate } from "../logger/rotateLog.js";
import { TunnelStateType, TunnelWarningCode, Warning } from "../types.js";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import CLIPrinter from "../utils/printer.js";
import { errorMessage, getRandomId } from "../utils/util.js";
import { getTunnelLogPath } from "../utils/configDir.js";
import {
    FileServerCommand, FileServerMessage, FileServerWorkerMessage,
} from "../workers/fileServerMessages.js";
import {
    FileShareSettings, MESSAGE_SHARE_NEEDS_PASSWORD, fileShareOf, forwardsToFreePort, hasBasicAuth,
    withForwardingPort, withoutFileShare,
} from "../utils/fileShareConfig.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/** `lastError.message` for a failed start when the SDK gives no reason. */
const START_FAILED_MESSAGE = "Failed to start tunnel";

function mapToSdkLogLevel(level: string): SdkLogLevel {
    if (level === "debug") return SdkLogLevel.DEBUG;
    if (level === "error") return SdkLogLevel.ERROR;
    return SdkLogLevel.INFO;
}

const STATS_HISTORY_LIMIT = 100;
/** How long a shared folder's file server gets to listen, and to close after `stop`. */
const SHARE_SERVER_START_TIMEOUT_MILLIS = 10_000;
const SHARE_SERVER_STOP_TIMEOUT_MILLIS = 5_000;
const MESSAGE_SHARE_SERVER_LOST = "The shared folder's file server stopped.";
const MESSAGE_SHARE_SERVER_NO_START = "The shared folder's file server did not start.";

/**
 * A shared folder's file server, in its own worker. It listens before the tunnel starts, and the tunnel forwards to
 * {@link port}.
 */
export interface ShareServerHandle {
    port: number;
    /** Asks the worker to close and delete unfinished batches, and ends it after 5 s. */
    stop(): Promise<void>;
}

/** Who asked the daemon for a tunnel. `device` is the device agent, acting for the dashboard's device page. */
export type TunnelOrigin = "app" | "cli" | "remote" | "device";

export interface ManagedTunnel {
    tunnelid: string;
    configId: string;
    tunnelName?: string;
    origin: TunnelOrigin;
    instance: TunnelInstance;
    tunnelConfig?: TunnelConfigurationV1;
    serveWorker?: Worker | null;
    warnings?: Warning[];
    serve?: string;
    /**
     * Set for a shared folder from the dashboard's `file_share` tool (`fileShareConfig.ts`). Its file server is
     * {@link shareServer}, never {@link serveWorker}. {@link tunnelConfig} keeps the forwarding to `localhost:0`, so
     * each start gets a free port again.
     */
    share?: FileShareSettings | null;
    shareServer?: ShareServerHandle | null;
    isStopped?: boolean;
    isStopping?: boolean;
    /**
     * Set on the entry a restart or config update replaces, until the new entry takes its place in the
     * maps. The entry stays listed, so `GET /tunnels` never drops the tunnel. It reports `starting` when
     * the new entry starts, and stays `exited` when a stopped tunnel only gets a new config.
     */
    rebuild?: { startsAfter: boolean };
    createdAt?: string;
    startedAt?: string | null;
    stoppedAt?: string | null;
    autoReconnect?: boolean;
    lastError: lastError;
}
export interface lastError {
    message: string;
    timestamp: string;
    isFatal: boolean;
}

export interface TunnelList {
    tunnelid: string;
    configId: string;
    tunnelName?: string;
    tunnelConfig: TunnelConfigurationV1;
    remoteurls: string[];
    serve?: string;
}

export interface TunnelCreationConfig extends TunnelConfigurationV1 {
    tunnelid?: string;
    tunnelName?: string;
    serve?: string;
}

export interface TunnelUpdateConfig extends TunnelConfigurationV1 {
    tunnelName?: string;
    serve?: string;
}

export class TunnelAlreadyRunningError extends Error {
    constructor(public readonly configId: string, public readonly existingTunnelId: string) {
        super(`Tunnel with configId "${configId}" is already running (tunnelid: ${existingTunnelId})`);
        this.name = "TunnelAlreadyRunningError";
    }
}

/** A restart or config update asked for a tunnel that another one is still rebuilding. */
export class TunnelRebuildInProgressError extends Error {
    constructor(public readonly tunnelId: string) {
        super(`Tunnel "${tunnelId}" is already restarting`);
        this.name = "TunnelRebuildInProgressError";
    }
}

export type StatsListener = (tunnelId: string, stats: TunnelUsageType) => void;
export type StoppedListener = (tunnelId: string) => void;
export type ErrorListener = (tunnelId: string, errorMsg: string, isFatal: boolean) => void;
export type PollingErrorListener = (tunnelId: string, errorMsg: string) => void;
export type DisconnectListener = (tunnelId: string, error: string, messages: string[]) => void;
export type TunnelWorkerErrorListner = (tunnelid: string, error: Error) => void;
export type StartListener = (tunnelId: string, urls: string[]) => void;
export type WillReconnectListener = (tunnelId: string, error: string, messages: string[]) => void;
export type ReconnectingListener = (tunnelId: string, retryCnt: number) => void;
export type ReconnectionCompletedListener = (tunnelId: string, urls: string[]) => void;
export type ReconnectionFailedListener = (tunnelId: string, retryCnt: number) => void;

export interface ITunnelManager {
    createTunnel(config: TunnelCreationConfig, origin?: TunnelOrigin): Promise<ManagedTunnel>;
    startTunnel(tunnelId: string): Promise<string[]>;
    stopTunnel(tunnelId: string): { configId: string; tunnelid: string };
    stopAllTunnels(): void;
    getTunnelUrls(tunnelId: string): Promise<string[]>;
    getAllTunnels(): Promise<TunnelList[]>;
    getTunnelStatus(tunnelId: string): Promise<string>;
    getTunnelInstance(configId?: string, tunnelId?: string): TunnelInstance;
    getTunnelConfig(configId?: string, tunnelId?: string): Promise<TunnelConfigurationV1>;
    restartTunnel(tunnelId: string): Promise<void>;
    updateConfig( newConfig: TunnelUpdateConfig, buildConfig: boolean ): Promise<ManagedTunnel>;
    getManagedTunnel(configId?: string, tunnelId?: string): ManagedTunnel;
    getTunnelGreetMessage(tunnelId: string): Promise<string | null>;
    getTunnelStats(tunnelId: string): TunnelUsageType[] | null;
    getLatestTunnelStats(tunnelId: string): TunnelUsageType | null;
    registerStatsListener(tunnelId: string, listener: StatsListener): Promise<[string, string]>;
    registerErrorListener(tunnelId: string, listener: ErrorListener): Promise<string>;
    registerPollingErrorListener(tunnelId: string, listener: PollingErrorListener): Promise<string>;
    registerWorkerErrorListner(tunnelId: string, listener: TunnelWorkerErrorListner): Promise<string>;
    deregisterWorkerErrorListener(tunnelId: string, listenerId: string): void;
    registerStartListener(tunnelId: string, listener: StartListener): Promise<string>;
    deregisterErrorListener(tunnelId: string, listenerId: string): void;
    deregisterPollingErrorListener(tunnelId: string, listenerId: string): void;
    registerDisconnectListener(tunnelId: string, listener: DisconnectListener): Promise<string>;
    deregisterDisconnectListener(tunnelId: string, listenerId: string): void;
    registerStoppedListener(tunnelId: string, listener: StoppedListener): Promise<string>;
    deregisterStoppedListener(tunnelId: string, listenerId: string): void;
    deregisterStatsListener(tunnelId: string, listenerId: string): void;
    getLocalserverTlsInfo(tunnelId: string): Promise<string | boolean>;
    removeStoppedTunnelByTunnelId(tunnelId: string): boolean;
    removeStoppedTunnelByConfigId(configId: string): boolean;
    registerWillReconnectListener(tunnelId: string, listener: WillReconnectListener): Promise<string>;
    deregisterWillReconnectListener(tunnelId: string, listenerId: string): void;
    registerReconnectingListener(tunnelId: string, listener: ReconnectingListener): Promise<string>;
    deregisterReconnectingListener(tunnelId: string, listenerId: string): void;
    registerReconnectionCompletedListener(tunnelId: string, listener: ReconnectionCompletedListener): Promise<string>;
    deregisterReconnectionCompletedListener(tunnelId: string, listenerId: string): void;
    registerReconnectionFailedListener(tunnelId: string, listener: ReconnectionFailedListener): Promise<string>;
    deregisterReconnectionFailedListener(tunnelId: string, listenerId: string): void;
}

export class TunnelManager implements ITunnelManager {

    private static instance: TunnelManager;
    private tunnelsByTunnelId: Map<string, ManagedTunnel> = new Map();
    private tunnelsByConfigId: Map<string, ManagedTunnel> = new Map();
    private tunnelStats: Map<string, TunnelUsageType[]> = new Map();
    private tunnelStatsListeners: Map<string, Map<string, StatsListener>> = new Map();
    private tunnelErrorListeners: Map<string, Map<string, ErrorListener>> = new Map();
    private tunnelPollingErrorListeners: Map<string, Map<string, PollingErrorListener>> = new Map();
    private tunnelDisconnectListeners: Map<string, Map<string, DisconnectListener>> = new Map();
    private tunnelStoppedListeners: Map<string, Map<string, StoppedListener>> = new Map();
    private tunnelWorkerErrorListeners: Map<string, Map<string, TunnelWorkerErrorListner>> = new Map();
    private tunnelStartListeners: Map<string, Map<string, StartListener>> = new Map();
    private tunnelWillReconnectListeners: Map<string, Map<string, WillReconnectListener>> = new Map();
    private tunnelReconnectingListeners: Map<string, Map<string, ReconnectingListener>> = new Map();
    private tunnelReconnectionCompletedListeners: Map<string, Map<string, ReconnectionCompletedListener>> = new Map();
    private tunnelReconnectionFailedListeners: Map<string, Map<string, ReconnectionFailedListener>> = new Map();

    private constructor() { }

    public static getInstance(): TunnelManager {
        if (!TunnelManager.instance) {
            TunnelManager.instance = new TunnelManager();
        }
        return TunnelManager.instance;
    }

    /**
     * Creates a new managed tunnel instance with the given configuration.
     * Optionally builds the config with forwarding rules based on buildConfig flag.
     * 
     * @param config - The tunnel configuration options
     * 
     * @throws {Error} When configId is invalid or empty
     * @throws {Error} When a tunnel with the given configId already exists
     * 
     * @returns {ManagedTunnel} A new managed tunnel instance containing the tunnel details,
     *                          status information, and statistics
     */
    async createTunnel(
        config: TunnelCreationConfig,
        origin: TunnelOrigin = "cli",
    ): Promise<ManagedTunnel> {
        const { configId, tunnelid: requestedTunnelId, tunnelName, name } = config;
        const tunnelid = requestedTunnelId || getRandomId();
        const autoReconnect = config.autoReconnect || false;
        const serve = this.resolveServePath(config);
        if (!configId || typeof configId !== 'string' || configId.trim() === '') {
            throw new Error("configId is required and must be a non-empty string");
        }

        const existing = this.tunnelsByConfigId.get(configId);
        if (existing && (!existing.isStopped || existing.rebuild)) {
            throw new TunnelAlreadyRunningError(configId, existing.tunnelid);
        }

            // When buildConfig is false, use config as-is
            return this._createTunnelWithProcessedConfig({
                configId,
                tunnelid,
                tunnelName: tunnelName || name,
                origin,
                originalConfig: config,
                serve,
                autoReconnect,
            });
    }

    /**
     * Internal method to create a tunnel with an already-processed configuration.
     * This is used by createTunnel, restartTunnel, and updateConfig to avoid config processing.
     * 
     * @param params - Configuration parameters with already-processed forwarding rules
     * @returns The created ManagedTunnel instance
     * @private
     */
    private async _createTunnelWithProcessedConfig(params: {
        configId: string;
        tunnelid: string;
        tunnelName?: string;
        origin: TunnelOrigin;
        originalConfig: TunnelConfigurationV1;
        serve?: string;
        autoReconnect: boolean;
    }): Promise<ManagedTunnel> {
        // Every tunnel reconnects without limit, whatever the caller sends.
        // libpinggy counts reconnects over the whole tunnel lifetime and never
        // resets the count, so any limit (an omitted value means its default of
        // 20) stops a long-running tunnel permanently. Create, restart and update
        // all pass through here, so this covers the CLI, the app, autostart, crash
        // recovery and remote management. See ARCHITECTURE.md section 17.
        const tunnelConfig: TunnelConfigurationV1 = { ...params.originalConfig, maxReconnectAttempts: 0 };
        // A shared folder's file server listens first: the tunnel forwards to the free port it got.
        const share = fileShareOf(tunnelConfig);
        let shareServer: ShareServerHandle | null = null;
        let instanceConfig = tunnelConfig;
        if (share) {
            if (!hasBasicAuth(tunnelConfig)) {
                throw new Error(MESSAGE_SHARE_NEEDS_PASSWORD);
            }
            shareServer = await this.startShareServer(share, params.tunnelid);
            const forwarding = withForwardingPort(tunnelConfig.forwarding, shareServer.port);
            instanceConfig = { ...tunnelConfig, forwarding };
        }
        const tunnelLogName = params.tunnelName || tunnelConfig?.name;
        const tunnelLogPath = getTunnelLogPath(params.tunnelid, params.origin, tunnelLogName);
        maybeRotate(tunnelLogPath);
        attachTunnelLogger(params.tunnelid, params.origin, tunnelLogName);
        // The tunnel-logging switch covers the worker's own lines and libpinggy's. libpinggy logs
        // to one file per process (see nativeLog.ts), so the worker gets no libpinggy path.
        const loggingEnabled = isTunnelLoggingEnabled();
        setNativeLogging(loggingEnabled);
        let instance;
        try {
            logger.debug("Creating tunnel instance with processed config", tunnelConfig);
            instance = await TunnelInstance.create(instanceConfig, {
                enabled: loggingEnabled,
                logLevel: mapToSdkLogLevel(getLogLevel()),
                logFilePath: tunnelLogPath,
                libpinggyLogPath: null,
            });
        } catch (e) {
            logger.error("Error creating tunnel instance:", e);
            detachTunnelLogger(params.tunnelid);
            await shareServer?.stop();
            throw e;
        }

        const now = new Date().toISOString();

        const managed: ManagedTunnel = {
            tunnelid: params.tunnelid,
            configId: params.configId,
            tunnelName: params.tunnelName,
            origin: params.origin,
            instance,
            tunnelConfig,
            serve: params.serve,
            share,
            shareServer,
            warnings: [],
            isStopped: false,
            createdAt: now,
            startedAt: null,
            stoppedAt: null,
            autoReconnect: params.autoReconnect,
            lastError: {} as ManagedTunnel["lastError"]
        }

        // Register stats & error callback for this tunnel
        instance.setTunnelEstablishedCallback(({ }) => {
            managed.startedAt = new Date().toISOString();
        });

        this.setupStatsCallback(params.tunnelid, managed);
        this.setupErrorCallback(params.tunnelid, managed);
        this.setupTunnelPollingErrorCallback(params.tunnelid, managed);
        this.setupDisconnectCallback(params.tunnelid, managed);
        this.setupWillReconnectCallback(params.tunnelid, managed);
        this.setupReconnectingCallback(params.tunnelid, managed);
        this.setupReconnectionCompletedCallback(params.tunnelid, managed);
        this.setupReconnectionFailedCallback(params.tunnelid, managed);
        this.setUpTunnelWorkerErrorCallback(params.tunnelid, managed)

        this.tunnelsByTunnelId.set(params.tunnelid, managed);
        this.tunnelsByConfigId.set(params.configId, managed);
        logger.info("Tunnel created", { configId: params.configId, tunnelId: params.tunnelid });
        return managed;
    }
    
    /**
     * Start a tunnel that was created but not yet started
     */
    async startTunnel(tunnelId: string): Promise<string[]> {
        const managed = this.tunnelsByTunnelId.get(tunnelId);
        if (!managed) {
            throw new Error(`Tunnel with id "${tunnelId}" not found`);
        }

        logger.info("Starting tunnel", { tunnelId });
        let urls: string[];
        try {
            urls = await managed.instance.start();
        } catch (error) {
            // The SDK's own reason, such as "Could not connect". It replaces the generic text the
            // polling error callback stored a moment earlier.
            const reason = errorMessage(error) || START_FAILED_MESSAGE;
            logger.warn("Failed to start tunnel", { tunnelId, error: reason });
            managed.isStopped = true;
            managed.stoppedAt = new Date().toISOString();
            managed.lastError = {
                message: reason,
                timestamp: new Date().toISOString(),
                isFatal: true
            };
            managed.isStopping = true;
            managed.instance.stop().catch((e) => {
                logger.debug("Stop after failed start", { tunnelId, error: errorMessage(e) });
            });
            void this.stopShareServer(managed);
            throw error;
        }

        logger.info("Tunnel started", { tunnelId, urls });

        logger.info("Checking serve config for tunnel", { tunnelId, serve: managed.serve });
        if (managed.serve && !managed.share) {
            this.startStaticFileServer(managed)
        } else {
            logger.debug("No serve path configured, skipping static file server", { tunnelId });
        }
        // Notify start listeners( now used to render tui again)
        try {
            const startListeners = this.tunnelStartListeners.get(tunnelId);
            if (startListeners) {
                for (const [id, listener] of startListeners) {
                    try {
                        listener(tunnelId, urls);
                    } catch (err) {
                        logger.debug("Error in start-listener callback", { listenerId: id, tunnelId, err });
                    }
                }
            }
        } catch (e) {
            logger.warn("Failed to notify start listeners", { tunnelId, e });
        }
        return urls;
    }

    /**
     * Stops a running tunnel and updates its status.
     *
     * @param tunnelId - The unique identifier of the tunnel to stop
     * @throws {Error} If the tunnel with the given tunnelId is not found
     * @remarks
     * - Clears the tunnel's remote URLs
     * - Updates the tunnel's state to Exited if stopped successfully
     * - Logs the stop operation with tunnelId and configId
     */
    stopTunnel(tunnelId: string): { configId: string; tunnelid: string } {
        const managed = this.tunnelsByTunnelId.get(tunnelId);
        if (!managed) {
            throw new Error(`Tunnel "${tunnelId}" not found`);
        }

        logger.info("Stopping tunnel", { tunnelId, configId: managed.configId });
        // Mark before instance.stop() so the SDK disconnect callback can
        // distinguish an intentional stop from a network drop and skip
        // notifying disconnect listeners (which would race a reconnect modal
        // into the attached TUI).
        managed.isStopping = true;
        try {
            void managed.instance.stop();
            if (managed.serveWorker) {
                logger.info("terminating serveWorker");
                void managed.serveWorker.terminate();
            }
            void this.stopShareServer(managed);
            this.tunnelStats.delete(tunnelId);
            this.tunnelStatsListeners.delete(tunnelId);
            // Remove runtime-only tracking data
            this.tunnelStats.delete(tunnelId);
            this.tunnelStatsListeners.delete(tunnelId);
            this.tunnelErrorListeners.delete(tunnelId);
            this.tunnelPollingErrorListeners.delete(tunnelId);
            this.tunnelDisconnectListeners.delete(tunnelId);
            this.tunnelWorkerErrorListeners.delete(tunnelId);
            this.tunnelStartListeners.delete(tunnelId);
            this.tunnelWillReconnectListeners.delete(tunnelId);
            this.tunnelReconnectingListeners.delete(tunnelId);
            this.tunnelReconnectionCompletedListeners.delete(tunnelId);
            this.tunnelReconnectionFailedListeners.delete(tunnelId);
            managed.serveWorker = null;
            managed.warnings = managed.warnings ?? [];
            managed.isStopped = true;
            managed.stoppedAt = new Date().toISOString();
            detachTunnelLogger(tunnelId);
            this.notifyStoppedListeners(tunnelId);
            logger.info("Tunnel stopped", { tunnelId, configId: managed.configId });
            return { configId: managed.configId, tunnelid: managed.tunnelid };
        } catch (error) {
            managed.isStopping = false;
            logger.error("Failed to stop tunnel", { tunnelId, error });
            throw error;
        }
    }

    private notifyStoppedListeners(tunnelId: string): void {
        const listeners = this.tunnelStoppedListeners.get(tunnelId);
        if (!listeners) return;
        for (const [id, listener] of listeners) {
            try {
                listener(tunnelId);
            } catch (err) {
                logger.debug("Error in stopped-listener callback", { listenerId: id, tunnelId, err });
            }
        }
        this.tunnelStoppedListeners.delete(tunnelId);
    }

    /**
     * Get all public URLs for a tunnel
     */
    async getTunnelUrls(tunnelId: string): Promise<string[]> {
            const managed = this.tunnelsByTunnelId.get(tunnelId);
            if (!managed) {
                logger.error(`Tunnel "${tunnelId}" not found when fetching URLs`);
                return [];
            }
            if(managed.isStopped){
                logger.debug(`Skipping URL fetch for stopped tunnel`, { tunnelId });
                 return [];   
            }
            const urls = await managed.instance.urls();
            return urls;
    }

    /**
     * Get all TunnelStatus currently managed by this TunnelManager
     * @returns An array of all TunnelStatus objects
     */
    async getAllTunnels(): Promise<TunnelList[]> {

        try {
            const tunnelList = await Promise.all(Array.from(this.tunnelsByTunnelId.values()).map(async (tunnel) => {
                
                return {
                    tunnelid: tunnel.tunnelid,
                    configId: tunnel.configId,
                    tunnelName: tunnel.tunnelName,
                    tunnelConfig: tunnel.tunnelConfig!,
                    remoteurls: (tunnel.isStopped || tunnel.lastError?.isFatal) ? [] : await this.getTunnelUrls(tunnel.tunnelid),
                    serve: tunnel.serve,
                };
            }));
            return tunnelList;
        } catch (err) {
            logger.error("Error fetching tunnels", { error: err });
            return [];
        }
    }

    /**
     * Re-apply the given log level, and the tunnel-logging switch, to every live tunnel's worker
     * JS logger. libpinggy has no log level at runtime, only on or off (see nativeLog.ts).
     */
    applyLogLevelToActiveTunnels(level: string): void {
        const sdkLevel = mapToSdkLogLevel(level);
        const loggingEnabled = isTunnelLoggingEnabled();
        for (const tunnel of this.tunnelsByTunnelId.values()) {
            if (tunnel.isStopped) continue;
            if (tunnel.lastError?.isFatal) continue;
            const logPath = getTunnelLogPath(tunnel.tunnelid, tunnel.origin, tunnel.tunnelName || tunnel.tunnelConfig?.name);
            tunnel.instance.setDebugLogging(loggingEnabled, sdkLevel, logPath).catch((err) => {
                logger.error("Failed to apply log level to tunnel", { tunnelId: tunnel.tunnelid, error: err?.message ?? err });
            });
        }
    }

    /**
     * Tunnel IDs whose ManagedTunnel is currently alive (not stopped, no fatal error).
     * Cheap, synchronous, suitable for hot paths like /logs/paths.
     */
    getActiveTunnelIds(): Set<string> {
        const ids = new Set<string>();
        for (const tunnel of this.tunnelsByTunnelId.values()) {
            if (tunnel.isStopped) continue;
            if (tunnel.lastError?.isFatal) continue;
            ids.add(tunnel.tunnelid);
        }
        return ids;
    }

    /**
     * Get status of a tunnel
     */
    async getTunnelStatus(tunnelId: string): Promise<string> {
        const managed = this.tunnelsByTunnelId.get(tunnelId);
        if (!managed) {
            logger.error(`Tunnel "${tunnelId}" not found when fetching status`);
            throw new Error(`Tunnel "${tunnelId}" not found`);
        }
        if (managed.rebuild?.startsAfter) {
            return TunnelStateType.Starting;
        }
        if (managed.isStopped) {
            return 'exited';
        }
        const status = await managed.instance.getStatus();
        return status;
    }

    /**
     * Stop all tunnels
     */
    stopAllTunnels(): void {
        for (const managed of this.tunnelsByTunnelId.values()) {
            // Skip already-stopped tunnels
            if (managed.isStopped) continue;
            try {
                void managed.instance.stop();
            } catch (e) {
                logger.warn("Error stopping tunnel instance", e);
            }
        }
        this.tunnelsByTunnelId.clear();
        this.tunnelsByConfigId.clear();
        this.tunnelStats.clear();
        this.tunnelStatsListeners.clear();
        this.tunnelErrorListeners.clear();
        this.tunnelPollingErrorListeners.clear();
        this.tunnelDisconnectListeners.clear();
        this.tunnelWorkerErrorListeners.clear();
        this.tunnelStartListeners.clear();
        this.tunnelWillReconnectListeners.clear();
        this.tunnelReconnectingListeners.clear();
        this.tunnelReconnectionCompletedListeners.clear();
        this.tunnelReconnectionFailedListeners.clear();
        logger.info("All tunnels stopped and cleared");
    }


    /**
     * Remove a stopped tunnel's records so it will no longer be returned by list methods.
     * 
     *
     * @param tunnelId - the tunnel id to remove
     * @returns true if the record was removed, false otherwise
     */
    removeStoppedTunnelByTunnelId(tunnelId: string): boolean {
        const managed = this.tunnelsByTunnelId.get(tunnelId);
        if (!managed) {
            logger.debug("Attempted to remove non-existent tunnel", { tunnelId });
            return false;
        }
        if (!managed.isStopped) {
            logger.warn("Attempted to remove tunnel that is not stopped", { tunnelId });
            return false;
        }
        if (managed.rebuild) {
            logger.warn("Attempted to remove tunnel that is restarting", { tunnelId });
            return false;
        }
        this._cleanupTunnelRecords(managed);
        logger.info("Removed stopped tunnel records", { tunnelId, configId: managed.configId });
        return true;
    }

    /**
     * Remove a stopped tunnel by its config id.
     * @param configId - the config id to remove
     * @returns true if the record was removed, false otherwise
     */
    removeStoppedTunnelByConfigId(configId: string): boolean {
        const managed = this.tunnelsByConfigId.get(configId);
        if (!managed) {
            logger.debug("Attempted to remove non-existent tunnel by configId", { configId });
            return false;
        }
        return this.removeStoppedTunnelByTunnelId(managed.tunnelid);
    }


    private _cleanupTunnelRecords(managed: ManagedTunnel): void {
        if (!managed.isStopped) {
            throw new Error(`Active tunnel "${managed.tunnelid}" cannot be removed`);
        }
        try {
            // If serveWorker exists and tunnel is already stopped, do NOT attempt to terminate it;
            // just clear the reference to allow GC.
            if (managed.serveWorker) {
                managed.serveWorker = null;
            }

            // remove stored maps and listeners
            this.tunnelStats.delete(managed.tunnelid);
            this.tunnelStatsListeners.delete(managed.tunnelid);
            this.tunnelErrorListeners.delete(managed.tunnelid);
            this.tunnelPollingErrorListeners.delete(managed.tunnelid);
            this.tunnelDisconnectListeners.delete(managed.tunnelid);
            this.tunnelWorkerErrorListeners.delete(managed.tunnelid);
            this.tunnelStartListeners.delete(managed.tunnelid);
            this.tunnelWillReconnectListeners.delete(managed.tunnelid);
            this.tunnelReconnectingListeners.delete(managed.tunnelid);
            this.tunnelReconnectionCompletedListeners.delete(managed.tunnelid);
            this.tunnelReconnectionFailedListeners.delete(managed.tunnelid);
            this.tunnelsByTunnelId.delete(managed.tunnelid);
            this.tunnelsByConfigId.delete(managed.configId);
        } catch (e) {
            logger.warn("Failed cleaning up tunnel records", { tunnelId: managed.tunnelid, error: e });
        }
    }


    /**
     * Get tunnel instance by either configId or tunnelId
     * @param configId - The configuration ID of the tunnel
     * @param tunnelId - The tunnel ID
     * @returns The tunnel instance
     * @throws Error if neither configId nor tunnelId is provided, or if tunnel is not found
     */
    getTunnelInstance(configId?: string, tunnelId?: string): TunnelInstance {
        if (configId) {
            const managed = this.tunnelsByConfigId.get(configId);
            if (!managed) {
                throw new Error(`Tunnel "${configId}" not found`);
            }
            return managed.instance;
        }
        if (tunnelId) {
            const managed = this.tunnelsByTunnelId.get(tunnelId);
            if (!managed) {
                throw new Error(`Tunnel "${tunnelId}" not found`);
            }
            return managed.instance;
        }
        throw new Error(`Either configId or tunnelId must be provided`);
    }

    /**
     * Get tunnel config by either configId or tunnelId
     * @param configId - The configuration ID of the tunnel
     * @param tunnelId - The tunnel ID
     * @returns The tunnel config
     * @throws Error if neither configId nor tunnelId is provided, or if tunnel is not found
     */
    getTunnelConfig(configId?: string, tunnelId?: string): Promise<TunnelConfigurationV1> {
        if (configId) {
            const managed = this.tunnelsByConfigId.get(configId);
            if (!managed) {
                return Promise.reject(new Error(`Tunnel with configId "${configId}" not found`));
            }
            return this.currentConfig(managed);
        }
        if (tunnelId) {
            const managed = this.tunnelsByTunnelId.get(tunnelId);
            if (!managed) {
                return Promise.reject(new Error(`Tunnel with tunnelId "${tunnelId}" not found`));
            }
            return this.currentConfig(managed);
        }
        return Promise.reject(new Error(`Either configId or tunnelId must be provided`));
    }

    /**
     * The instance's config, asked of its worker. A stopped instance has let its worker go, so a stopped
     * tunnel, including one a restart is replacing, answers with the config it was built from.
     */
    private currentConfig(managed: ManagedTunnel): Promise<TunnelConfigurationV1> {
        if (managed.isStopped) {
            return Promise.resolve(managed.tunnelConfig!);
        }
        const config = Promise.resolve(<TunnelConfigurationV1>managed.instance.getConfig());
        if (!managed.share) {
            return config;
        }
        // A shared folder reports `localhost:0`, not this run's port: an update that sends it back keeps the folder.
        return config.then((running) => ({ ...running, forwarding: managed.tunnelConfig!.forwarding }));
    }

    /**
     * Stop a tunnel instance and wait for the stop to settle, capped by a
     * timeout. Failure is logged, not thrown: the caller replaces the
     * instance either way and a hung stop must not block that forever.
     */
    private async stopInstanceGuarded(managed: ManagedTunnel, timeoutMs = 5000): Promise<void> {
        let timer: NodeJS.Timeout | undefined;
        try {
            await Promise.race([
                managed.instance.stop(),
                new Promise<never>((_, reject) => {
                    timer = setTimeout(() => reject(new Error(`Stop timed out after ${timeoutMs}ms`)), timeoutMs);
                }),
            ]);
        } catch (e) {
            logger.warn("Failed to stop tunnel instance before replacement", {
                tunnelId: managed.tunnelid,
                error: errorMessage(e),
            });
        } finally {
            if (timer) clearTimeout(timer);
        }
    }

    /**
     * Marks the entry a restart or config update replaces. It stays in both maps until
     * `_createTunnelWithProcessedConfig` sets the new entry under the same ids. When the new entry
     * starts, the entry reports `starting`, and an error from an earlier run no longer describes it.
     */
    private beginRebuild(managed: ManagedTunnel, startsAfter: boolean): void {
        if (managed.rebuild) {
            throw new TunnelRebuildInProgressError(managed.tunnelid);
        }
        managed.rebuild = { startsAfter };
        if (startsAfter) {
            managed.lastError = {} as ManagedTunnel["lastError"];
        }
    }

    /** Stops the instance being replaced, and marks it stopped so no reader calls it again. */
    private async stopForRebuild(managed: ManagedTunnel): Promise<void> {
        await this.stopShareServer(managed);
        if (managed.isStopped) {
            return;
        }
        await this.stopInstanceGuarded(managed);
        managed.isStopped = true;
        managed.stoppedAt = new Date().toISOString();
    }

    /**
     * Ends a failed rebuild. When the old entry is still in the maps, it stays listed as stopped with
     * the reason. A new entry that failed to start already holds its own error.
     */
    private failRebuild(managed: ManagedTunnel, error: unknown): void {
        managed.rebuild = undefined;
        if (this.tunnelsByTunnelId.get(managed.tunnelid) !== managed) {
            return;
        }
        managed.isStopped = true;
        managed.stoppedAt = managed.stoppedAt ?? new Date().toISOString();
        managed.lastError = {
            message: errorMessage(error) || START_FAILED_MESSAGE,
            timestamp: new Date().toISOString(),
            isFatal: true,
        };
    }

    /**
     * Restarts a tunnel with its current configuration.
     * This function will stop the tunnel if it's running and start it again.
     * All configurations including additional forwarding rules are preserved.
     */
    async restartTunnel(tunnelid: string): Promise<void> {
        // Get the existing tunnel
        const existingTunnel = this.tunnelsByTunnelId.get(tunnelid);
        if (!existingTunnel) {
            throw new Error(`Tunnel "${tunnelid}" not found`);
        }
        this.beginRebuild(existingTunnel, true);

        logger.info("Initiating tunnel restart", {
            tunnelId: tunnelid,
            configId: existingTunnel.configId
        });

        try {
            // Store the current configuration
            const tunnelName = existingTunnel.tunnelName;
            const currentConfigId = existingTunnel.configId;
            const currentConfig = existingTunnel.tunnelConfig;
            const currentServe = existingTunnel.serve;
            const autoReconnect = existingTunnel.autoReconnect || false;
            const currentOrigin = existingTunnel.origin;

            // Stop the old instance and wait for it to settle. Skipping the
            // wait leaks the token session on the server and the replacement
            // start is rejected with "token already active".
            await this.stopForRebuild(existingTunnel);

            // The old entry stays in both maps until the new one replaces it.
            this.tunnelStats.delete(tunnelid);
            this.tunnelStatsListeners.delete(tunnelid);
            this.tunnelErrorListeners.delete(tunnelid);
            this.tunnelPollingErrorListeners.delete(tunnelid);
            this.tunnelDisconnectListeners.delete(tunnelid);
            this.tunnelWorkerErrorListeners.delete(tunnelid);
            this.tunnelStartListeners.delete(tunnelid);
            this.tunnelWillReconnectListeners.delete(tunnelid);
            this.tunnelReconnectingListeners.delete(tunnelid);
            this.tunnelReconnectionCompletedListeners.delete(tunnelid);
            this.tunnelReconnectionFailedListeners.delete(tunnelid);

            // Create a new tunnel with the same configuration
            const newTunnel = await this._createTunnelWithProcessedConfig({
                configId: currentConfigId,
                tunnelid,
                tunnelName,
                origin: currentOrigin,
                originalConfig: currentConfig!,
                serve: currentServe,
                autoReconnect,
            });

            // Preserve the createdAt timestamp
            if (existingTunnel.createdAt) {
                newTunnel.createdAt = existingTunnel.createdAt;
            }

            // Start the new tunnel
            await this.startTunnel(newTunnel.tunnelid);

        } catch (error) {
            this.failRebuild(existingTunnel, error);
            logger.error("Failed to restart tunnel", {
                tunnelid,
                error: error instanceof Error ? error.message : 'Unknown error'
            });
            throw new Error(`Failed to restart tunnel: ${error instanceof Error ? error.message : 'Unknown error'}`);
        }
    }

    /**
     * Carry lifecycle state from a replaced tunnel over to its replacement:
     * keep createdAt, start the replacement if the old tunnel was running,
     * otherwise keep it stopped with the original timestamps.
     */
    private async applyPreservedLifecycle(
        tunnel: ManagedTunnel,
        prior: { isStopped?: boolean; createdAt?: string | null; startedAt?: string | null; stoppedAt?: string | null },
    ): Promise<void> {
        if (prior.createdAt) {
            tunnel.createdAt = prior.createdAt;
        }
        if (!prior.isStopped) {
            await this.startTunnel(tunnel.tunnelid);
            return;
        }
        // A stopped tunnel keeps no file server: the next start opens a new one.
        await this.stopShareServer(tunnel);
        tunnel.isStopped = true;
        tunnel.startedAt = prior.startedAt;
        tunnel.stoppedAt = prior.stoppedAt ?? new Date().toISOString();
    }

    /**
     * Updates the configuration of an existing tunnel.
     *
     * This method handles the process of updating a tunnel's configuration while preserving
     * its state. If the tunnel is running, it will be stopped, updated, and restarted.
     * In case of failure, it attempts to restore the original configuration.
     * 
     * @param newConfig - The new configuration to apply, including configid and optional additional forwarding
     * 
     * @returns Promise resolving to the updated ManagedTunnel
     * @throws Error if the tunnel is not found or if the update process fails
     */
    async updateConfig(
        newConfig: TunnelUpdateConfig,
    ): Promise<ManagedTunnel> {
        const { configId, tunnelName: newTunnelName } = newConfig;

        if (!configId || configId.trim().length === 0) {
            throw new Error(`Invalid configId: "${configId}"`);
        }
        // Get the existing tunnel
        const existingTunnel = this.tunnelsByConfigId.get(configId);
        if (!existingTunnel) {
            throw new Error(`Tunnel with config id "${configId}" not found`);
        }

        // Store the current state
        const isStopped = existingTunnel.isStopped;
        const currentTunnelConfig = existingTunnel.tunnelConfig!;
        const currentTunnelId = existingTunnel.tunnelid;
        const currentTunnelConfigId = existingTunnel.configId;
        const currentTunnelName = existingTunnel.tunnelName;
        const currentServe = existingTunnel.serve;
        const currentAutoReconnect = existingTunnel.autoReconnect || false;
        const currentOrigin = existingTunnel.origin;
        const currentCreatedAt = existingTunnel.createdAt;
        const currentStartedAt = existingTunnel.startedAt;
        const currentStoppedAt = existingTunnel.stoppedAt;
        // A shared folder given another forwarding address becomes an ordinary tunnel: no file server of either kind.
        const dropsShare = !!existingTunnel.share && !forwardsToFreePort(newConfig.forwarding);
        const requestedConfig = dropsShare ? withoutFileShare(newConfig) : newConfig;
        if (fileShareOf(requestedConfig) && !hasBasicAuth(requestedConfig)) {
            this.endForMissingPassword(existingTunnel);
            throw new Error(MESSAGE_SHARE_NEEDS_PASSWORD);
        }
        const requestedServe = this.resolveServePath(requestedConfig);
        const keptServe = dropsShare ? undefined : currentServe;
        this.beginRebuild(existingTunnel, !isStopped);

        try {
            // Stop the existing tunnel if running and wait, otherwise the old
            // session can still hold the token when the new instance starts.
            // The old entry stays in both maps until the new one replaces it.
            await this.stopForRebuild(existingTunnel);

            // Build config for the new configuration
            const mergedBaseConfig = {
                ...requestedConfig,
                configId: configId,
                tunnelName: newTunnelName !== undefined ? newTunnelName : currentTunnelName,
                serve: requestedServe !== undefined ? requestedServe : keptServe
            };

            // Build the config with forwarding rules (only for new config)
            const effectiveServe = requestedServe !== undefined ? requestedServe : keptServe;
            const effectiveTunnelName = newTunnelName !== undefined ? newTunnelName : currentTunnelName;

            // Create the new tunnel with the config
            const newTunnel = await this._createTunnelWithProcessedConfig({
                configId: configId,
                tunnelid: currentTunnelId,
                tunnelName: effectiveTunnelName,
                origin: currentOrigin,
                originalConfig: mergedBaseConfig,
                serve: effectiveServe,
                autoReconnect: currentAutoReconnect,
            });

            await this.applyPreservedLifecycle(newTunnel, {
                isStopped,
                createdAt: currentCreatedAt,
                startedAt: currentStartedAt,
                stoppedAt: currentStoppedAt,
            });

            logger.info("Tunnel configuration updated", {
                tunnelId: newTunnel.tunnelid,
                configId: newTunnel.configId,
                isStopped: isStopped
            });

            return newTunnel;

        } catch (error) {
            logger.error("Error updating tunnel configuration", {
                configId: configId,
                error: errorMessage(error)
            });
            // If anything fails during the update, try to restore the previous state
            try {
                const originalTunnel = await this._createTunnelWithProcessedConfig({
                    configId: currentTunnelConfigId,
                    tunnelid: currentTunnelId,
                    tunnelName: currentTunnelName,
                    origin: currentOrigin,
                    originalConfig: currentTunnelConfig,
                    serve: currentServe,
                    autoReconnect: currentAutoReconnect,
                });
                await this.applyPreservedLifecycle(originalTunnel, {
                    isStopped,
                    createdAt: currentCreatedAt,
                    startedAt: currentStartedAt,
                    stoppedAt: currentStoppedAt,
                });
                logger.warn("Restored original tunnel configuration after update failure", {
                    currentTunnelId,
                    error: errorMessage(error)
                });
            } catch (restoreError) {
                logger.error("Failed to restore original tunnel configuration", {
                    currentTunnelId,
                    error: errorMessage(restoreError)
                });
            }
            this.failRebuild(existingTunnel, error);
            // Re-throw the original error
            throw error;
        }
    }

    /**
     * Retrieve the ManagedTunnel object by either configId or tunnelId.
     * Throws an error if neither id is provided or the tunnel is not found.
     */
    getManagedTunnel(configId?: string, tunnelId?: string): ManagedTunnel {
        if (configId) {
            const managed = this.tunnelsByConfigId.get(configId);
            if (!managed) {
                throw new Error(`Tunnel "${configId}" not found`);
            }
            return managed;
        }
        if (tunnelId) {
            const managed = this.tunnelsByTunnelId.get(tunnelId);
            if (!managed) {
                throw new Error(`Tunnel "${tunnelId}" not found`);
            }
            return managed;
        }
        throw new Error(`Either configId or tunnelId must be provided`);

    }

    async getTunnelGreetMessage(tunnelId: string): Promise<string | null> {
        const managed = this.tunnelsByTunnelId.get(tunnelId);
        if (!managed) {
            logger.error(`Tunnel "${tunnelId}" not found when fetching greet message`);
            return null;
        }
        try {
            if (managed.isStopped) {

                return null;
            }
            const messages = await managed.instance.getGreetMessage();
            if (Array.isArray(messages)) {
                return messages.join(" ");
            }
            return messages ?? null;
        } catch (e) {
            logger.error(
                `Error fetching greet message for tunnel "${tunnelId}": ${e instanceof Error ? e.message : String(e)
                }`
            );
            return null;
        }
    }



    getTunnelStats(tunnelId: string): TunnelUsageType[] | null {
        const managed = this.tunnelsByTunnelId.get(tunnelId);
        if (!managed) {
            return null;
        }
        // Return the latest stats or null if none available yet
        const stats = this.tunnelStats.get(tunnelId);
        return stats || null;
    }

    getLatestTunnelStats(tunnelId: string): TunnelUsageType | null {
        const managed = this.tunnelsByTunnelId.get(tunnelId);
        if (!managed) {
            return null;
        }
        const stats = this.tunnelStats.get(tunnelId);
        if (stats && stats.length > 0) {
            return stats[stats.length - 1];
        }
        return null;
    }

    /**
     * Registers a listener function to receive tunnel statistics updates.
     * The listener will be called whenever any tunnel's stats are updated.
     * 
     * @param tunnelId - The tunnel ID to listen to stats for
     * @param listener - Function that receives tunnelId and stats when updates occur
     * @returns A unique listener ID that can be used to deregister the listener and tunnelId
     * 
     * @throws {Error} When the specified tunnelId does not exist
     */
    registerStatsListener(tunnelId: string, listener: StatsListener): Promise<[string, string]> {
        // Verify tunnel exists
        const managed = this.tunnelsByTunnelId.get(tunnelId);
        if (!managed) {
            return Promise.reject(new Error(`Tunnel "${tunnelId}" not found`));
        }

        // Initialize listeners map for this tunnel if it doesn't exist
        if (!this.tunnelStatsListeners.has(tunnelId)) {
            this.tunnelStatsListeners.set(tunnelId, new Map());
        }
        const listenerId = getRandomId();
        const tunnelListeners = this.tunnelStatsListeners.get(tunnelId)!;
        tunnelListeners.set(listenerId, listener);

        logger.info("Stats listener registered for tunnel", { tunnelId, listenerId });
        return Promise.resolve([listenerId, tunnelId]);
    }

    registerErrorListener(tunnelId: string, listener: ErrorListener): Promise<string> {
        const managed = this.tunnelsByTunnelId.get(tunnelId);
        if (!managed) {
            return Promise.reject(new Error(`Tunnel "${tunnelId}" not found`));
        }

        if (!this.tunnelErrorListeners.has(tunnelId)) {
            this.tunnelErrorListeners.set(tunnelId, new Map());
        }
        const listenerId = getRandomId();
        const tunnelErrorListeners = this.tunnelErrorListeners.get(tunnelId)!;
        tunnelErrorListeners.set(listenerId, listener);

        logger.info("Error listener registered for tunnel", { tunnelId, listenerId });
        return Promise.resolve(listenerId);
    }

    registerPollingErrorListener(tunnelId: string, listener: PollingErrorListener): Promise<string> {
        const managed = this.tunnelsByTunnelId.get(tunnelId);
        if (!managed) {
            return Promise.reject(new Error(`Tunnel "${tunnelId}" not found`));
        }

        if (!this.tunnelPollingErrorListeners.has(tunnelId)) {
            this.tunnelPollingErrorListeners.set(tunnelId, new Map());
        }

        const listenerId = getRandomId();
        this.tunnelPollingErrorListeners.get(tunnelId)!.set(listenerId, listener);
        logger.info("Polling error listener registered for tunnel", { tunnelId, listenerId });
        return Promise.resolve(listenerId);
    }



    registerDisconnectListener(tunnelId: string, listener: DisconnectListener): Promise<string> {
        const managed = this.tunnelsByTunnelId.get(tunnelId);
        if (!managed) {
            return Promise.reject(new Error(`Tunnel "${tunnelId}" not found`));
        }

        if (!this.tunnelDisconnectListeners.has(tunnelId)) {
            this.tunnelDisconnectListeners.set(tunnelId, new Map());
        }

        const listenerId = getRandomId();
        const tunnelDisconnectListeners = this.tunnelDisconnectListeners.get(tunnelId)!;
        tunnelDisconnectListeners.set(listenerId, listener);

        logger.info("Disconnect listener registered for tunnel", { tunnelId, listenerId });
        return Promise.resolve(listenerId);
    }

    registerWorkerErrorListner(tunnelId: string, listener: TunnelWorkerErrorListner): Promise<string> {
        const managed = this.tunnelsByTunnelId.get(tunnelId);
        if (!managed) {
            return Promise.reject(new Error(`Tunnel "${tunnelId}" not found`));
        }

        if (!this.tunnelWorkerErrorListeners.has(tunnelId)) {
            this.tunnelWorkerErrorListeners.set(tunnelId, new Map());
        }

        const listenerId = getRandomId();
        const tunnelWorkerErrorListner = this.tunnelWorkerErrorListeners.get(tunnelId);
        tunnelWorkerErrorListner?.set(listenerId, listener);
        logger.info("TunnelWorker error listener registered for tunnel", { tunnelId, listenerId });
        return Promise.resolve(listenerId);
    }

    deregisterWorkerErrorListener(tunnelId: string, listenerId: string): void {
        const listeners = this.tunnelWorkerErrorListeners.get(tunnelId);
        if (!listeners) {
            logger.warn("No worker error listeners found for tunnel", { tunnelId });
            return;
        }
        const removed = listeners.delete(listenerId);
        if (removed) {
            logger.info("Worker error listener deregistered", { tunnelId, listenerId });
            if (listeners.size === 0) {
                this.tunnelWorkerErrorListeners.delete(tunnelId);
            }
        } else {
            logger.warn("Attempted to deregister non-existent worker error listener", { tunnelId, listenerId });
        }
    }

    registerStartListener(tunnelId: string, listener: StartListener): Promise<string> {
        const managed = this.tunnelsByTunnelId.get(tunnelId);
        if (!managed) {
            return Promise.reject(new Error(`Tunnel "${tunnelId}" not found`));
        }

        if (!this.tunnelStartListeners.has(tunnelId)) {
            this.tunnelStartListeners.set(tunnelId, new Map());
        }

        const listenerId = getRandomId();
        const listeners = this.tunnelStartListeners.get(tunnelId)!;
        listeners.set(listenerId, listener);

        logger.info("Start listener registered for tunnel", { tunnelId, listenerId });
        return Promise.resolve(listenerId);
    }

    registerWillReconnectListener(tunnelId: string, listener: WillReconnectListener): Promise<string> {
        const managed = this.tunnelsByTunnelId.get(tunnelId);
        if (!managed) {
            return Promise.reject(new Error(`Tunnel "${tunnelId}" not found`));
        }

        if (!this.tunnelWillReconnectListeners.has(tunnelId)) {
            this.tunnelWillReconnectListeners.set(tunnelId, new Map());
        }

        const listenerId = getRandomId();
        this.tunnelWillReconnectListeners.get(tunnelId)!.set(listenerId, listener);

        logger.info("WillReconnect listener registered for tunnel", { tunnelId, listenerId });
        return Promise.resolve(listenerId);
    }

    registerReconnectingListener(tunnelId: string, listener: ReconnectingListener): Promise<string> {
        const managed = this.tunnelsByTunnelId.get(tunnelId);
        if (!managed) {
            return Promise.reject(new Error(`Tunnel "${tunnelId}" not found`));
        }

        if (!this.tunnelReconnectingListeners.has(tunnelId)) {
            this.tunnelReconnectingListeners.set(tunnelId, new Map());
        }

        const listenerId = getRandomId();
        this.tunnelReconnectingListeners.get(tunnelId)!.set(listenerId, listener);

        logger.info("Reconnecting listener registered for tunnel", { tunnelId, listenerId });
        return Promise.resolve(listenerId);
    }

    registerReconnectionCompletedListener(tunnelId: string, listener: ReconnectionCompletedListener): Promise<string> {
        const managed = this.tunnelsByTunnelId.get(tunnelId);
        if (!managed) {
            return Promise.reject(new Error(`Tunnel "${tunnelId}" not found`));
        }

        if (!this.tunnelReconnectionCompletedListeners.has(tunnelId)) {
            this.tunnelReconnectionCompletedListeners.set(tunnelId, new Map());
        }

        const listenerId = getRandomId();
        this.tunnelReconnectionCompletedListeners.get(tunnelId)!.set(listenerId, listener);

        logger.info("ReconnectionCompleted listener registered for tunnel", { tunnelId, listenerId });
        return Promise.resolve(listenerId);
    }

    registerReconnectionFailedListener(tunnelId: string, listener: ReconnectionFailedListener): Promise<string> {
        const managed = this.tunnelsByTunnelId.get(tunnelId);
        if (!managed) {
            return Promise.reject(new Error(`Tunnel "${tunnelId}" not found`));
        }

        if (!this.tunnelReconnectionFailedListeners.has(tunnelId)) {
            this.tunnelReconnectionFailedListeners.set(tunnelId, new Map());
        }

        const listenerId = getRandomId();
        this.tunnelReconnectionFailedListeners.get(tunnelId)!.set(listenerId, listener);
        logger.info("ReconnectionFailed listener registered for tunnel", { tunnelId, listenerId });
        return Promise.resolve(listenerId);
    }

    /**
     * Removes a previously registered stats listener.
     * 
    * @param tunnelId - The tunnel ID the listener was registered for
    * @param listenerId - The unique ID returned when the listener was registered
    */
    deregisterStatsListener(tunnelId: string, listenerId: string): void {
        const tunnelListeners = this.tunnelStatsListeners.get(tunnelId);
        if (!tunnelListeners) {
            logger.warn("No listeners found for tunnel", { tunnelId });
            return;
        }

        const removed = tunnelListeners.delete(listenerId);
        if (removed) {
            logger.info("Stats listener deregistered", { tunnelId, listenerId });

            // Clean up empty listener map
            if (tunnelListeners.size === 0) {
                this.tunnelStatsListeners.delete(tunnelId);
            }
        } else {
            logger.warn("Attempted to deregister non-existent stats listener", { tunnelId, listenerId });
        }
    }

    deregisterErrorListener(tunnelId: string, listenerId: string): void {
        const listeners = this.tunnelErrorListeners.get(tunnelId);
        if (!listeners) {
            logger.warn("No error listeners found for tunnel", { tunnelId });
            return;
        }
        const removed = listeners.delete(listenerId);
        if (removed) {
            logger.info("Error listener deregistered", { tunnelId, listenerId });
            if (listeners.size === 0) {
                this.tunnelErrorListeners.delete(tunnelId);
            }
        } else {
            logger.warn("Attempted to deregister non-existent error listener", { tunnelId, listenerId });
        }
    }

    deregisterPollingErrorListener(tunnelId: string, listenerId: string): void {
        const listeners = this.tunnelPollingErrorListeners.get(tunnelId);
        if (!listeners) {
            logger.warn("No polling error listeners found for tunnel", { tunnelId });
            return;
        }

        const removed = listeners.delete(listenerId);
        if (removed) {
            logger.info("Polling error listener deregistered", { tunnelId, listenerId });
            if (listeners.size === 0) {
                this.tunnelPollingErrorListeners.delete(tunnelId);
            }
        } else {
            logger.warn("Attempted to deregister non-existent polling error listener", { tunnelId, listenerId });
        }
    }

    deregisterDisconnectListener(tunnelId: string, listenerId: string): void {
        const listeners = this.tunnelDisconnectListeners.get(tunnelId);
        if (!listeners) {
            logger.warn("No disconnect listeners found for tunnel", { tunnelId });
            return;
        }
        const removed = listeners.delete(listenerId);
        if (removed) {
            logger.info("Disconnect listener deregistered", { tunnelId, listenerId });
            if (listeners.size === 0) {
                this.tunnelDisconnectListeners.delete(tunnelId);
            }
        } else {
            logger.warn("Attempted to deregister non-existent disconnect listener", { tunnelId, listenerId });
        }
    }

    registerStoppedListener(tunnelId: string, listener: StoppedListener): Promise<string> {
        const managed = this.tunnelsByTunnelId.get(tunnelId);
        if (!managed) {
            return Promise.reject(new Error(`Tunnel "${tunnelId}" not found`));
        }
        if (!this.tunnelStoppedListeners.has(tunnelId)) {
            this.tunnelStoppedListeners.set(tunnelId, new Map());
        }
        const listenerId = getRandomId();
        this.tunnelStoppedListeners.get(tunnelId)!.set(listenerId, listener);
        return Promise.resolve(listenerId);
    }

    deregisterStoppedListener(tunnelId: string, listenerId: string): void {
        const listeners = this.tunnelStoppedListeners.get(tunnelId);
        if (!listeners) return;
        listeners.delete(listenerId);
        if (listeners.size === 0) {
            this.tunnelStoppedListeners.delete(tunnelId);
        }
    }

    deregisterWillReconnectListener(tunnelId: string, listenerId: string): void {
        const listeners = this.tunnelWillReconnectListeners.get(tunnelId);
        if (!listeners) {
            logger.warn("No will-reconnect listeners found for tunnel", { tunnelId });
            return;
        };
        const removed = listeners.delete(listenerId);
        if (removed) {
            logger.info("WillReconnect listener deregistered", { tunnelId, listenerId });
            if (listeners.size === 0) {
                this.tunnelWillReconnectListeners.delete(tunnelId);
            }

        } else {
            logger.warn("Attempted to deregister non-existent will-reconnect listener", { tunnelId, listenerId });
        }
    }

    deregisterReconnectingListener(tunnelId: string, listenerId: string): void {
        const listeners = this.tunnelReconnectingListeners.get(tunnelId);
        if (!listeners) {
            logger.warn("No reconnecting listeners found for tunnel", { tunnelId });
            return;
        };
        const removed = listeners.delete(listenerId);
        if (removed) {
            logger.info("Reconnecting listener deregistered", { tunnelId, listenerId });
            if (listeners.size === 0) {
                this.tunnelReconnectingListeners.delete(tunnelId);
            }
        } else {
            logger.warn("Attempted to deregister non-existent reconnecting listener", { tunnelId, listenerId });
        }
    }

    deregisterReconnectionCompletedListener(tunnelId: string, listenerId: string): void {
        const listeners = this.tunnelReconnectionCompletedListeners.get(tunnelId);
        if (!listeners) {
            logger.warn("No reconnection completed listeners found for tunnel", { tunnelId });
            return;
        }
        const removed = listeners.delete(listenerId);
        if (removed) {
            logger.info("Reconnection completed listener deregistered", { tunnelId, listenerId });
            if (listeners.size === 0) {
                this.tunnelReconnectionCompletedListeners.delete(tunnelId);
            }
        } else {
            logger.warn("Attempted to deregister non-existent reconnection completed listener", { tunnelId, listenerId });
        }
    }

    deregisterReconnectionFailedListener(tunnelId: string, listenerId: string): void {
        const listeners = this.tunnelReconnectionFailedListeners.get(tunnelId);
        if (!listeners) {
            logger.warn("No reconnection failed listeners found for tunnel", { tunnelId });
            return;
        }
        const removed = listeners.delete(listenerId);
        if (removed) {
            logger.info("Reconnection failed listener deregistered", { tunnelId, listenerId });
            if (listeners.size === 0) {
                this.tunnelReconnectionFailedListeners.delete(tunnelId);
            }
        } else {
            logger.warn("Attempted to deregister non-existent reconnection failed listener", { tunnelId, listenerId });
        }
    }

    async getLocalserverTlsInfo(tunnelId: string): Promise<string | false> {
        const managed = this.tunnelsByTunnelId.get(tunnelId);
        if (!managed) {
            logger.error(`Tunnel "${tunnelId}" not found when fetching local server TLS info`);
            return false;
        }

        try {
            if (managed.isStopped) {

                return false;
            }
            const tlsInfo = await managed.instance.getLocalServerTls();
            if (tlsInfo) {
                return tlsInfo;
            }
            return false;
        } catch (e) {
            logger.error(`Error fetching TLS info for tunnel "${tunnelId}": ${e instanceof Error ? e.message : e}`);
            return false;
        }
    }


    /**
     * Sets up the stats callback for a tunnel during creation.
     * This callback will update stored stats and notify all registered listeners.
     */
    private setupStatsCallback(tunnelId: string, managed: ManagedTunnel): void {
        try {
            const callback = (usage: Record<string, unknown>) => {
                this.updateStats(tunnelId, usage);
            };

            // Set the callback on the tunnel instance
            managed.instance.setUsageUpdateCallback(callback);
            logger.debug("Stats callback set up for tunnel", { tunnelId });

        } catch (error) {
            logger.warn("Failed to set up stats callback", { tunnelId, error });
        }
    }

    private setupTunnelPollingErrorCallback(tunnelId: string, managed: ManagedTunnel): void {
        try {
            const callback = ({ error } : {
                error: Error;
            }) => {
                try {
                    const errorMessage = error instanceof Error ? error.message : String(error);
                    logger.info("Tunnel reported polling error", { tunnelId, errorMessage });
                    const managedTunnel = this.tunnelsByTunnelId.get(tunnelId);
                    if (managedTunnel) {
                        managedTunnel.lastError = {
                            message: errorMessage,
                            timestamp: new Date().toISOString(),
                            isFatal: true
                        };
                    }

                    this.notifyPollingErrorListeners(tunnelId, errorMessage);
                } catch (e) {
                    logger.warn("Error handling tunnel polling error callback", { tunnelId, e });
                }
            };

            managed.instance.setPollingErrorCallback(callback);
            logger.debug("Tunnel polling error callback set up for tunnel", { tunnelId });
        }catch (error) {
            logger.warn("Failed to set up tunnel polling error callback", { tunnelId, error });
        }
    }

    private notifyPollingErrorListeners(tunnelId: string, errorMsg: string): void {
        try {
            const listeners = this.tunnelPollingErrorListeners.get(tunnelId);
            if (!listeners) {
                return;
            }

            for (const [id, listener] of listeners) {
                try {
                    listener(tunnelId, errorMsg);
                } catch (err) {
                    logger.debug("Error in polling-error-listener callback", { listenerId: id, tunnelId, err });
                }
            }
        } catch (err) {
            logger.debug("Failed to notify polling error listeners", { tunnelId, err });
        }
    }

    private notifyErrorListeners(tunnelId: string, errorMsg: string, isFatal: boolean): void {
        try {
            const listeners = this.tunnelErrorListeners.get(tunnelId);
            if (!listeners) {
                return;
            }
            for (const [id, listener] of listeners) {
                try {
                    listener(tunnelId, errorMsg, isFatal);
                } catch (err) {
                    logger.debug("Error in error-listener callback", { listenerId: id, tunnelId, err });
                }
            }
        } catch (err) {
            logger.debug("Failed to notify error listeners", { tunnelId, err });
        }
    }

    private setupErrorCallback(tunnelId: string, managed: ManagedTunnel): void {
        try {
            const callback = ({ errorNo, error, recoverable }: {
                errorNo: number;
                error: string;
                recoverable: boolean;
            }) => {
                try {
                    const msg = typeof error === "string" ? error : String(error);
                    const isFatal = true;
                    logger.debug("Tunnel reported error", { tunnelId, errorNo, errorMsg: msg, recoverable });

                    const managedTunnel = this.tunnelsByTunnelId.get(tunnelId);
                    if (managedTunnel) {
                        managedTunnel.lastError = {
                            message: msg,
                            timestamp: new Date().toISOString(),
                            isFatal: false
                        };
                    }

                    this.notifyErrorListeners(tunnelId, msg, isFatal);

                    // TODO: IF the error is fatal, we can stop the tunnel and exit.
                } catch (e) {
                    logger.warn("Error handling tunnel error callback", { tunnelId, e });
                }
            };

            managed.instance.setTunnelErrorCallback(callback);
            logger.debug("Error callback set up for tunnel", { tunnelId });
        } catch (error) {
            logger.warn("Failed to set up error callback", { tunnelId, error });
        }
    }

    private setupDisconnectCallback(tunnelId: string, managed: ManagedTunnel): void {
        try {
            const callback = ({ error, messages }: {
                error: string;
                messages: string[];
            }) => {
                try {
                    logger.debug("Tunnel disconnected", { tunnelId, error, messages });
                    const managedTunnel = this.tunnelsByTunnelId.get(tunnelId);
                    if (managedTunnel) {
                        managedTunnel.isStopped = true;
                        managedTunnel.stoppedAt = new Date().toISOString();
                    }

                    // SDK fires disconnect synchronously from instance.stop().
                    // When stopTunnel() set isStopping, the "stopped" event will
                    // be emitted instead — don't double-notify subscribers.
                    if (managedTunnel?.isStopping) {
                        return;
                    }

                    const listeners = this.tunnelDisconnectListeners.get(tunnelId);
                    if (!listeners) {
                        return;
                    }
                    for (const [id, listener] of listeners) {
                        try {
                            listener(tunnelId, error, messages);
                        } catch (err) {
                            logger.debug("Error in disconnect-listener callback", { listenerId: id, tunnelId, err });
                        }
                    }
                } catch (e) {
                    logger.warn("Error handling tunnel disconnect callback", { tunnelId, e });
                }
            };

            managed.instance.setTunnelDisconnectedCallback(callback);
            logger.debug("Disconnect callback set up for tunnel", { tunnelId });
        } catch (error) {
            logger.warn("Failed to set up disconnect callback", { tunnelId, error });
        }
    }

    /**
     * Called when the tunnel disconnects and the SDK is about to start reconnecting.
     * Notifies registered will-reconnect listeners.
     */
    private setupWillReconnectCallback(tunnelId: string, managed: ManagedTunnel): void {
        try {
            const callback = ({ error, messages }: { error: string; messages: string[] }) => {
                try {
                    logger.info("Tunnel will reconnect", { tunnelId, error, messages });
                    const listeners = this.tunnelWillReconnectListeners.get(tunnelId);
                    if (!listeners) {
                        return;
                    }
                    for (const [id, listener] of listeners) {
                        try {
                            listener(tunnelId, error, messages);
                        } catch (err) {
                            logger.debug("Error in will-reconnect-listener callback", { listenerId: id, tunnelId, err });
                        }
                    }
                } catch (e) {
                    logger.warn("Error handling will-reconnect callback", { tunnelId, e });
                }
            };

            managed.instance.setWillReconnectCallback(callback);
            logger.debug("WillReconnect callback set up for tunnel", { tunnelId });
        } catch (error) {
            logger.warn("Failed to set up will-reconnect callback", { tunnelId, error });
        }
    }

    /**
     * Called for each reconnection attempt with the current retry count.
     * Notifies registered reconnecting listeners.
     */
    private setupReconnectingCallback(tunnelId: string, managed: ManagedTunnel): void {
        try {
            const callback = ({ retryCnt }: { retryCnt: number }) => {
                try {
                    logger.info("Tunnel reconnecting", { tunnelId, retryCnt });
                    const listeners = this.tunnelReconnectingListeners.get(tunnelId);
                    if (!listeners) {
                        return;
                    }
                    for (const [id, listener] of listeners) {
                        try {
                            listener(tunnelId, retryCnt);
                        } catch (err) {
                            logger.debug("Error in reconnecting-listener callback", { listenerId: id, tunnelId, err });
                        }
                    }
                } catch (e) {
                    logger.warn("Error handling reconnecting callback", { tunnelId, e });
                }
            };

            managed.instance.setReconnectingCallback(callback);
            logger.debug("Reconnecting callback set up for tunnel", { tunnelId });
        } catch (error) {
            logger.warn("Failed to set up reconnecting callback", { tunnelId, error });
        }
    }

    /**
     * Called when reconnection succeeds. Updates tunnel state back to active,
     * and notifies registered reconnection-completed and start listeners with new URLs.
     */
    private setupReconnectionCompletedCallback(tunnelId: string, managed: ManagedTunnel): void {
        try {
            const callback = ({ urls }: { urls: string[] }) => {
                try {
                    logger.info("Tunnel reconnection completed", { tunnelId, urls });

                    // An intentional stop can race an in-flight reconnect. Don't let a
                    // reconnection that completes after stopTunnel() resurrect the tunnel.
                    const managedTunnel = this.tunnelsByTunnelId.get(tunnelId);
                    if (managedTunnel?.isStopping || managedTunnel?.isStopped) {
                        return;
                    }

                    // Restore tunnel state since it's live again
                    if (managedTunnel) {
                        managedTunnel.isStopped = false;
                        managedTunnel.startedAt = new Date().toISOString();
                        managedTunnel.stoppedAt = null;
                    }

                    // Notify reconnection-completed listeners
                    const listeners = this.tunnelReconnectionCompletedListeners.get(tunnelId);
                    if (listeners) {
                        for (const [id, listener] of listeners) {
                            try {
                                listener(tunnelId, urls);
                            } catch (err) {
                                logger.debug("Error in reconnection-completed-listener callback", { listenerId: id, tunnelId, err });
                            }
                        }
                    }

                    // Also notify start listeners so TUI/consumers can update with new URLs
                    const startListeners = this.tunnelStartListeners.get(tunnelId);
                    if (startListeners) {
                        for (const [id, listener] of startListeners) {
                            try {
                                listener(tunnelId, urls);
                            } catch (err) {
                                logger.debug("Error in start-listener callback on reconnection", { listenerId: id, tunnelId, err });
                            }
                        }
                    }
                } catch (e) {
                    logger.warn("Error handling reconnection-completed callback", { tunnelId, e });
                }
            };

            managed.instance.setReconnectionCompletedCallback(callback);
            logger.debug("ReconnectionCompleted callback set up for tunnel", { tunnelId });
        } catch (error) {
            logger.warn("Failed to set up reconnection-completed callback", { tunnelId, error });
        }
    }

    /**
     * Called when all reconnection attempts are exhausted.
     * Marks the tunnel as stopped and notifies registered reconnection-failed listeners.
     */
    private setupReconnectionFailedCallback(tunnelId: string, managed: ManagedTunnel): void {
        try {
            const callback = ({ retryCnt }: { retryCnt: number }) => {
                try {
                    logger.error("Tunnel reconnection failed", { tunnelId, retryCnt });

                    // Mark tunnel as permanently stopped
                    const managedTunnel = this.tunnelsByTunnelId.get(tunnelId);
                    if (managedTunnel) {
                        managedTunnel.isStopped = true;
                        managedTunnel.stoppedAt = new Date().toISOString();
                    }

                    const listeners = this.tunnelReconnectionFailedListeners.get(tunnelId);
                    if (!listeners) {
                        return;
                    }
                    for (const [id, listener] of listeners) {
                        try {
                            listener(tunnelId, retryCnt);
                        } catch (err) {
                            logger.debug("Error in reconnection-failed-listener callback", { listenerId: id, tunnelId, err });
                        }
                    }
                } catch (e) {
                    logger.warn("Error handling reconnection-failed callback", { tunnelId, e });
                }
            };

            managed.instance.setReconnectionFailedCallback(callback);
            logger.debug("ReconnectionFailed callback set up for tunnel", { tunnelId });
        } catch (error) {
            logger.warn("Failed to set up reconnection-failed callback", { tunnelId, error });
        }
    }

    private setUpTunnelWorkerErrorCallback(tunnelId: string, managed: ManagedTunnel): void {
        try {
            const callback = (error: Error) => {
                try {
                    logger.debug("Error in Tunnel Worker", { tunnelId, errorMessage: error.message });

                    const listeners = this.tunnelWorkerErrorListeners.get(tunnelId);
                    if (!listeners) {
                        return;
                    }
                    for (const [id, listener] of listeners) {
                        try {
                            listener(tunnelId, error);
                        } catch (err) {
                            logger.debug("Error in worker-error-listener callback", { listenerId: id, tunnelId, err });
                        }
                    }
                } catch (e) {
                    logger.warn("Error handling tunnel worker error callback", { tunnelId, e });
                }
            };

            managed.instance.setWorkerErrorCallback(callback);
            logger.debug("Disconnect callback set up for tunnel", { tunnelId });

        } catch (error) {
            logger.warn("Failed to setup tunnel worker error callback")

        }
    }


    /**
     * Updates the stored stats for a tunnel and notifies all registered listeners.
     */
    private updateStats(tunnelId: string, rawUsage: Record<string, unknown>): void {
        try {
            // Normalize the stats
            const normalizedStats = this.normalizeStats(rawUsage);

            const existingStats = this.tunnelStats.get(tunnelId) ?? [];
            const updatedStats = existingStats.length >= STATS_HISTORY_LIMIT
                ? [...existingStats.slice(existingStats.length - STATS_HISTORY_LIMIT + 1), normalizedStats]
                : [...existingStats, normalizedStats];
            this.tunnelStats.set(tunnelId, updatedStats);

            // Notify all registered listeners for this specific tunnel
            const tunnelListeners = this.tunnelStatsListeners.get(tunnelId);
            if (tunnelListeners) {
                for (const [listenerId, listener] of tunnelListeners) {
                    try {
                        listener(tunnelId, normalizedStats);
                    } catch (error) {
                        logger.warn("Error in stats listener callback", { listenerId, tunnelId, error });
                    }
                }
            }

            logger.debug("Stats updated and listeners notified", {
                tunnelId,
                listenersCount: tunnelListeners?.size || 0
            });
        } catch (error) {
            logger.warn("Error updating stats", { tunnelId, error });
        }
    }

    /**
     * Normalizes raw usage data from the SDK into a consistent TunnelStats format.
     */
    private normalizeStats(rawStats: Record<string, unknown>): TunnelUsageType {
        const elapsed = this.parseNumber(rawStats.elapsedTime ?? 0);
        const liveConns = this.parseNumber(rawStats.numLiveConnections ?? 0);
        const totalConns = this.parseNumber(rawStats.numTotalConnections ?? 0);
        const reqBytes = this.parseNumber(rawStats.numTotalReqBytes ?? 0);
        const resBytes = this.parseNumber(rawStats.numTotalResBytes ?? 0);
        const txBytes = this.parseNumber(rawStats.numTotalTxBytes ?? 0);

        return {
            elapsedTime: elapsed,
            numLiveConnections: liveConns,
            numTotalConnections: totalConns,
            numTotalReqBytes: reqBytes,
            numTotalResBytes: resBytes,
            numTotalTxBytes: txBytes,
        };
    }

    private parseNumber(value: unknown): number {
        const parsed = typeof value === 'number' ? value : parseInt(String(value), 10);
        return isNaN(parsed) ? 0 : parsed;
    }

    /**
     * Read serve path only from config.optional.serve.
     */
    private resolveServePath(config: TunnelConfigurationV1 & { serve?: string }): string | undefined {
        const optional = (config as TunnelConfigurationV1 & { optional?: { serve?: string } }).optional;
        const servePath = optional?.serve;
        logger.debug("resolveServePath", { servePath, hasOptional: !!optional, optionalKeys: optional ? Object.keys(optional) : [] });
        return servePath;
    }

    /** Ends a shared folder whose update leaves it without a password, with that as the reason. */
    private endForMissingPassword(managed: ManagedTunnel): void {
        if (!managed.isStopped) {
            this.stopTunnel(managed.tunnelid);
        }
        managed.lastError = {
            message: MESSAGE_SHARE_NEEDS_PASSWORD, timestamp: new Date().toISOString(), isFatal: true,
        };
    }

    private stopShareServer(managed: ManagedTunnel): Promise<void> {
        const handle = managed.shareServer;
        if (!handle) {
            return Promise.resolve();
        }
        managed.shareServer = null;
        return handle.stop();
    }

    private shareWorkerPath(): string {
        return path.join(path.dirname(fileURLToPath(import.meta.url)), "workers", "file_serve_worker.cjs");
    }

    /**
     * Starts a shared folder's file server in a worker and waits for its port. After that, the worker's `idle` stops
     * the tunnel, and a worker that ends on its own stops the tunnel with a reason.
     */
    private async startShareServer(share: FileShareSettings, tunnelId: string): Promise<ShareServerHandle> {
        const worker = new Worker(this.shareWorkerPath(), {
            workerData: { dir: share.folder, forwarding: "localhost:0", upload: share.upload, share: true },
        });
        let exited = false;
        let stopping = false;
        const exitedPromise = new Promise<void>((resolve) => worker.once("exit", () => {
            exited = true;
            resolve();
        }));

        const port = await new Promise<number>((resolve, reject) => {
            // The worker's later exit or error belongs to the running server, not to this start.
            let settled = false;
            const fail = (error: Error) => {
                if (settled) {
                    return;
                }
                settled = true;
                clearTimeout(timer);
                worker.off("message", onMessage);
                stopping = true;
                void worker.terminate();
                reject(error);
            };
            const onMessage = (msg: FileServerWorkerMessage) => {
                if (settled) {
                    return;
                }
                if (msg.type === FileServerMessage.Started && typeof msg.portNum === "number") {
                    settled = true;
                    clearTimeout(timer);
                    worker.off("message", onMessage);
                    resolve(msg.portNum);
                } else if (msg.type === FileServerMessage.Error) {
                    fail(new Error(msg.error));
                }
            };
            const timer = setTimeout(() => fail(new Error(MESSAGE_SHARE_SERVER_NO_START)),
                SHARE_SERVER_START_TIMEOUT_MILLIS);
            worker.on("message", onMessage);
            worker.once("error", (err) => fail(err instanceof Error ? err : new Error(String(err))));
            void exitedPromise.then(() => fail(new Error(MESSAGE_SHARE_SERVER_NO_START)));
        });

        const handle: ShareServerHandle = {
            port,
            stop: async () => {
                stopping = true;
                if (exited) {
                    return;
                }
                worker.postMessage({ type: FileServerCommand.Stop });
                let timer: NodeJS.Timeout | undefined;
                const timedOut = new Promise<void>((resolve) => {
                    timer = setTimeout(resolve, SHARE_SERVER_STOP_TIMEOUT_MILLIS);
                });
                await Promise.race([exitedPromise, timedOut]);
                clearTimeout(timer);
                if (!exited) {
                    await worker.terminate();
                }
            },
        };
        const ownsTunnel = () => this.tunnelsByTunnelId.get(tunnelId)?.shareServer === handle;
        worker.on("message", (msg: FileServerWorkerMessage) => {
            if (msg.type === FileServerMessage.Idle && ownsTunnel()) {
                logger.info("Shared folder idle, stopping its tunnel", { tunnelId });
                this.stopTunnel(tunnelId);
            }
        });
        worker.on("error", (err) => {
            logger.warn("Shared folder file server error", { tunnelId, error: errorMessage(err) });
        });
        void exitedPromise.then(() => {
            const managed = this.tunnelsByTunnelId.get(tunnelId);
            if (stopping || !managed || managed.shareServer !== handle || managed.isStopped) {
                return;
            }
            logger.warn("Shared folder file server ended, stopping its tunnel", { tunnelId });
            managed.shareServer = null;
            this.stopTunnel(tunnelId);
            managed.lastError = {
                message: MESSAGE_SHARE_SERVER_LOST, timestamp: new Date().toISOString(), isFatal: true,
            };
        });
        logger.info("Shared folder file server listening", { tunnelId, port, upload: share.upload });
        return handle;
    }

    private startStaticFileServer(managed: ManagedTunnel): void {
        try {
            const __filename = fileURLToPath(import.meta.url);
            const __dirname = path.dirname(__filename);

            const fileServerWorkerPath = path.join(__dirname, "workers", "file_serve_worker.cjs");

            logger.info("Starting static file server worker", {
                dir: managed.serve,
                forwarding: JSON.stringify(managed.tunnelConfig?.forwarding),
                workerPath: fileServerWorkerPath,
            });

            const staticServerWorker = new Worker(fileServerWorkerPath, {
                workerData: {
                    dir: managed.serve,
                    forwarding: managed.tunnelConfig?.forwarding,
                },
            });

            staticServerWorker.on("message", (msg: FileServerWorkerMessage) => {
                switch (msg.type) {
                    case FileServerMessage.Started:
                        logger.info("Static file server started", { dir: managed.serve, port: msg.portNum });
                        break;

                    case FileServerMessage.Warning:
                        if (msg.code === "INVALID_TUNNEL_SERVE_PATH") {
                            managed.warnings = managed.warnings ?? [];
                            managed.warnings.push({ code: msg.code as TunnelWarningCode, message: msg.message });
                        }
                        CLIPrinter.warn(msg.message);
                        break;

                    case FileServerMessage.Error:
                        managed.warnings = managed.warnings ?? [];
                        managed.warnings.push({
                            code: "UNKNOWN_WARNING" as TunnelWarningCode,
                            message: msg.error,
                        });
                        break;
                }
            });

            managed.serveWorker = staticServerWorker;
        } catch (error) {
            logger.error("Error starting static file server", error);
        }
    }

}
