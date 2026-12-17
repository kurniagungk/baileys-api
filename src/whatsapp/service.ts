import makeWASocket, {
	DisconnectReason,
	isJidBroadcast,
	makeCacheableSignalKeyStore,
	fetchLatestWaWebVersion,
} from "baileys";
import type { ConnectionState, SocketConfig, WASocket, proto } from "baileys";
import { Store, useSession } from "./store";
import { prisma } from "@/config/database";
import { logger, delay, emitEvent } from "@/utils";
import { WAStatus } from "@/types";
import type { Boom } from "@hapi/boom";
import type { Response } from "express";
import { toDataURL } from "qrcode";
import type { WebSocket as WebSocketType } from "ws";
import env from "@/config/env";

export type Session = Omit<WASocket, "destroy"> & {
	destroy: () => Promise<void>;
	store: Store;
	waStatus?: WAStatus;
};

type createSessionOptions = {
	sessionId: string;
	res?: Response;
	SSE?: boolean;
	pairingCode?: boolean;
	phoneNumber?: string;
	webhookUrl?: string | null;
	readIncomingMessages?: boolean;
	socketConfig?: SocketConfig;
};

class WhatsappService {
	private static sessions = new Map<string, Session>();
	private static starting = new Map<string, Promise<void>>();
	private static deletingSessions = new Set<string>();
	private static retries = new Map<string, number>();
	private static SSEQRGenerations = new Map<string, number>();

	private static whatsappVersion: {
		version: [number, number, number];
		isLatest: boolean;
	} | null = null;

	constructor() {
		this.init();
	}

	private async init() {
		if (!WhatsappService.whatsappVersion) {
			WhatsappService.whatsappVersion = await fetchLatestWaWebVersion();
		}

		const storedSessions = await prisma.session.findMany({
			select: { sessionId: true, data: true, webhookUrl: true },
			where: { id: { startsWith: env.SESSION_CONFIG_ID } },
		});
		for (const { sessionId, data, webhookUrl } of storedSessions) {
			const { readIncomingMessages, ...socketConfig } = JSON.parse(data);
			WhatsappService.createSession({
				sessionId,
				readIncomingMessages,
				socketConfig,
				webhookUrl,
			});
		}
	}

	private static updateWaConnection(sessionId: string, waStatus: WAStatus) {
		if (WhatsappService.sessions.has(sessionId)) {
			const _session = WhatsappService.sessions.get(sessionId)!;
			WhatsappService.sessions.set(sessionId, { ..._session, waStatus });
			emitEvent("connection.update", sessionId, { status: waStatus });
		}
	}

	private static shouldReconnect(sessionId: string) {
		let attempts = WhatsappService.retries.get(sessionId) ?? 0;

		if (attempts < (env.MAX_RECONNECT_RETRIES ?? 5)) {
			attempts += 1;
			WhatsappService.retries.set(sessionId, attempts);
			return true;
		}
		return false;
	}

	static async createSession(options: createSessionOptions) {
		const { sessionId, res } = options;
		if (WhatsappService.starting.has(sessionId) || WhatsappService.deletingSessions.has(sessionId)) {
			const message = { error: "Session already starting" };
			if (options.SSE) res?.end(`data: ${JSON.stringify(message)}\n\n`);
			else res?.status(409).json(message);
			return false;
		}
		const startup = WhatsappService.openSession(options);
		WhatsappService.starting.set(sessionId, startup);
		try {
			await startup;
			return true;
		} catch (error) {
			logger.error({ sessionId, error }, "Failed to start session");
			if (res && !res.headersSent) res.status(500).json({ error: "Unable to create session" });
			else if (res && !res.writableEnded) {
				if (options.SSE) res.write(`data: ${JSON.stringify({ error: "Unable to create session" })}\n\n`);
				res.end();
			}
			return false;
		} finally {
			WhatsappService.starting.delete(sessionId);
		}
	}

	private static async deleteSessionData(sessionId: string) {
		await prisma.$transaction([
			prisma.chat.deleteMany({ where: { sessionId } }),
			prisma.contact.deleteMany({ where: { sessionId } }),
			prisma.message.deleteMany({ where: { sessionId } }),
			prisma.groupMetadata.deleteMany({ where: { sessionId } }),
			prisma.label.deleteMany({ where: { sessionId } }),
			prisma.session.deleteMany({ where: { sessionId } }),
		]);
	}

	private static async openSession(options: createSessionOptions) {
		const {
			sessionId,
			res,
			SSE = false,
			readIncomingMessages = false,
			socketConfig,
			pairingCode = false,
			phoneNumber,
			webhookUrl,
		} = options;

		const configID = `${env.SESSION_CONFIG_ID}-${sessionId}`;
		let connectionState: Partial<ConnectionState> = { connection: "close" };
		let pairingCodeSent = false;
		const getRecoveryOptions = () => {
			if (SSE && res && !res.writableEnded) res.end();
			const recoveryOptions = { ...options, SSE: false };
			delete recoveryOptions.res;
			return recoveryOptions;
		};

		let deleting = false;
		let closed = false;
		let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
		const isCurrent = () => WhatsappService.sessions.get(sessionId)?.ev === socket.ev;

		const disconnect = async (endResponse = true) => {
			closed = true;
			if (reconnectTimer) {
				clearTimeout(reconnectTimer);
				reconnectTimer = undefined;
			}
			if (endResponse && SSE && res && !res.writableEnded) res.end();
			store.unlisten();
			socket.ev.off("creds.update", saveCreds);
			try {
				await socket.end(undefined);
			} catch (error) {
				logger.warn({ sessionId, error }, "Failed to end socket");
			} finally {
				if (isCurrent()) {
					WhatsappService.sessions.delete(sessionId);
					WhatsappService.retries.delete(sessionId);
					WhatsappService.SSEQRGenerations.delete(sessionId);
				}
			}
		};

		const clearSession = async () => {
			try {
				await WhatsappService.deleteSessionData(sessionId);
			} finally {
				await disconnect();
			}
		};

		const destroy = async () => {
			if (deleting || (closed && !reconnectTimer) || !isCurrent()) {
				throw new Error("Session unavailable");
			}
			deleting = true;
			if (reconnectTimer) {
				clearTimeout(reconnectTimer);
				reconnectTimer = undefined;
			} else {
				try {
					await socket.logout();
				} catch (error) {
					deleting = false;
					if (closed) await handleConnectionClose();
					throw error;
				}
				WhatsappService.updateWaConnection(sessionId, WAStatus.Disconected);
			}
			await clearSession();
		};

		const handleConnectionClose = async () => {
			closed = true;
			const startup = WhatsappService.starting.get(sessionId);
			if (startup) {
				try {
					await startup;
				} catch {
					return;
				}
				if (!isCurrent()) return;
			}
			const code = (connectionState.lastDisconnect?.error as Boom)?.output?.statusCode;
			const restartRequired = code === DisconnectReason.restartRequired;
			WhatsappService.updateWaConnection(sessionId, WAStatus.Disconected);

			if (restartRequired) WhatsappService.retries.delete(sessionId);
			if (
				code === DisconnectReason.loggedOut ||
				code === DisconnectReason.connectionReplaced ||
				(!restartRequired && !WhatsappService.shouldReconnect(sessionId))
			) {
				logger.warn(
					{ sessionId, code, attempts: WhatsappService.retries.get(sessionId) },
					"Session disconnected, automatic retries stopped",
				);
				if (res && !SSE && !res.headersSent) {
					res.status(500).json({ error: "Unable to create session" });
				}
				if (code === DisconnectReason.loggedOut) {
					try {
						await clearSession();
					} catch (error) {
						logger.error({ sessionId, error }, "Failed to clear logged-out session");
					}
					return;
				}
				await disconnect();
				return;
			}

			logger.info(
				{ attempts: WhatsappService.retries.get(sessionId) ?? 0, sessionId, code },
				"Reconnecting...",
			);
			const recovery = getRecoveryOptions();
			reconnectTimer = setTimeout(async () => {
				reconnectTimer = undefined;
				if (isCurrent() && !deleting) {
					const started = await WhatsappService.createSession(recovery);
					if (!started && isCurrent() && !deleting) await disconnect();
				}
			}, restartRequired ? 0 : env.RECONNECT_INTERVAL);
		};

		const handleNormalConnectionUpdate = async () => {
			if (connectionState.qr?.length) {
				if (res && !res.headersSent) {
					try {
						const qr = await toDataURL(connectionState.qr);
						WhatsappService.updateWaConnection(sessionId, WAStatus.WaitQrcodeAuth);
						emitEvent("qrcode.updated", sessionId, { qr });
						res.status(200).json({ qr });
						return;
					} catch (e: Error | unknown) {
						logger.error(e, "An error occurred during QR generation");
						emitEvent(
							"qrcode.updated",
							sessionId,
							undefined,
							"error",
							`Unable to generate QR code: ${e instanceof Error ? e.message : String(e)}`,
						);
						res.status(500).json({ error: "Unable to generate QR" });
					}
				}
				await disconnect();
			}
		};

		const handlePairingConnectionUpdate = async () => {
			// Pairing code di-request langsung setelah makeWASocket (Pola A doc Baileys).
			// Handler ini sengaja no-op agar QR event tidak mengganggu pairing flow.
		};

		const handleSSEConnectionUpdate = async () => {
			let qr: string | undefined = undefined;
			if (connectionState.qr?.length) {
				try {
					WhatsappService.updateWaConnection(sessionId, WAStatus.WaitQrcodeAuth);
					qr = await toDataURL(connectionState.qr);
				} catch (e: Error | unknown) {
					logger.error(e, "An error occurred during QR generation");
					emitEvent(
						"qrcode.updated",
						sessionId,
						undefined,
						"error",
						`Unable to generate QR code: ${e instanceof Error ? e.message : String(e)}`,
					);
				}
			}

			if (closed || deleting || !isCurrent()) return;
			const currentGenerations = WhatsappService.SSEQRGenerations.get(sessionId) ?? 0;
			if (
				!res ||
				res.writableEnded ||
				(qr && currentGenerations >= (env.SSE_MAX_QR_GENERATION ?? 5))
			) {
				res && !res.writableEnded && res.end();
				await disconnect();
				return;
			}

			const data = { ...connectionState, qr };
			if (qr) {
				WhatsappService.SSEQRGenerations.set(sessionId, currentGenerations + 1);
				emitEvent("qrcode.updated", sessionId, { qr });
			}
			res.write(`data: ${JSON.stringify(data)}\n\n`);
		};

		const handleConnectionUpdate = pairingCode
			? handlePairingConnectionUpdate
			: SSE
				? handleSSEConnectionUpdate
				: handleNormalConnectionUpdate;

		const { state, saveCreds } = await useSession(sessionId);

		if (!WhatsappService.whatsappVersion) {
			throw new Error("WhatsApp version not initialized");
		}
		const { version } = WhatsappService.whatsappVersion;

		const socket = makeWASocket({
			keepAliveIntervalMs: 30000,
			defaultQueryTimeoutMs: undefined,
			connectTimeoutMs: 60000,
			browser: pairingCode
				? ["Windows", "Chrome", "114.0.5735.198"] // Use specific browser version for pairing
				: [env.BOT_NAME || "Whatsapp Bot", "Chrome", "3.0"],
			generateHighQualityLinkPreview: true,
			shouldSyncHistoryMessage: () => true,
			...socketConfig,
			auth: {
				creds: state.creds,
				keys: makeCacheableSignalKeyStore(state.keys, logger),
			},
			version,
			logger,
			shouldIgnoreJid: (jid) => isJidBroadcast(jid),
			getMessage: async (key) => {
				if (!key.remoteJid || !key.id) return undefined;

				const data = await prisma.message.findFirst({
					where: { remoteJid: key.remoteJid, id: key.id, sessionId },
					select: { key: true, message: true },
				});
				const storedKey = data?.key as proto.IMessageKey | undefined;
				if (!storedKey || (storedKey.fromMe === true) !== (key.fromMe === true)) {
					return undefined;
				}

				return (data?.message || undefined) as proto.IMessage | undefined;
			},
		});

		const store = new Store(sessionId, socket.ev);

		WhatsappService.sessions.set(sessionId, {
			...socket,
			destroy,
			store,
			waStatus: WAStatus.Unknown,
		});

		socket.ev.on("creds.update", saveCreds);

		const requestPairingCodeIfNeeded = async (update: Partial<ConnectionState>) => {
			// Pola B Baileys: requestPairingCode hanya aman setelah ws OPEN
			// (event `qr` di-emit setelah noise handshake selesai).
			if (
				!pairingCode ||
				pairingCodeSent ||
				socket.authState.creds.registered ||
				!update.qr
			) {
				return;
			}
			pairingCodeSent = true; // set SEBELUM await agar tidak race

			if (!phoneNumber) {
				if (res && !res.headersSent) {
					res.status(400).json({
						error: "phoneNumber is required when pairingCode is true",
					});
				}
				await disconnect();
				return;
			}
			try {
				const phone = phoneNumber.replace(/\D/g, "");
				logger.info({ sessionId, phone }, "Requesting pairing code...");
				const code = await socket.requestPairingCode(phone);
				logger.info({ sessionId, code }, "Pairing code generated successfully");
				if (res && !res.headersSent) {
					res.status(200).json({ pairingCode: code });
				}
			} catch (e: Error | unknown) {
				logger.error(e, "An error occurred during pairing code generation");
				pairingCodeSent = false; // izinkan retry jika benar-benar gagal
				if (res && !res.headersSent) {
					res.status(500).json({ error: "Unable to generate pairing code" });
				}
				await disconnect();
			}
		};

		socket.ev.on("connection.update", async (update) => {
			if (closed || !isCurrent()) return;
			if (deleting) {
				if (update.connection === "close") {
					connectionState = update;
					closed = true;
				}
				return;
			}
			connectionState = update;
			const { connection } = update;

			if (connection === "open") {
				WhatsappService.updateWaConnection(
					sessionId,
					update.isNewLogin ? WAStatus.Authenticated : WAStatus.Connected,
				);
				WhatsappService.retries.delete(sessionId);
				WhatsappService.SSEQRGenerations.delete(sessionId);
			}
			if (connection === "close") return handleConnectionClose();
			if (connection === "connecting")
				WhatsappService.updateWaConnection(sessionId, WAStatus.PullingWAData);

			await requestPairingCodeIfNeeded(update);
			if (!closed && !deleting && isCurrent()) await handleConnectionUpdate();
		});

		if (readIncomingMessages) {
			socket.ev.on("messages.upsert", async (m) => {
				for (const message of m.messages) {
					if (message.key.fromMe || m.type !== "notify") continue;
					try {
						await delay(1000);
						await socket.readMessages([message.key]);
					} catch (error: Error | unknown) {
						const errorMessage = error instanceof Error ? error.message : String(error);
						logger.error(
							{ session: sessionId, error: errorMessage },
							"Error reading message",
						);
					}
				}
			});
		}

		try {
			await prisma.session.upsert({
				create: {
					id: configID,
					sessionId,
					webhookUrl: webhookUrl ?? null,
					data: JSON.stringify({ readIncomingMessages, ...socketConfig }),
				},
				update: {
					...(webhookUrl !== undefined ? { webhookUrl } : {}),
					data: JSON.stringify({ readIncomingMessages, ...socketConfig }),
				},
				where: { sessionId_id: { id: configID, sessionId } },
			});
		} catch (error) {
			await disconnect(false);
			throw error;
		}
	}

	static getSessionStatus(session: Session) {
		const state = ["CONNECTING", "CONNECTED", "DISCONNECTING", "DISCONNECTED"];
		let status = state[(session.ws as unknown as WebSocketType).readyState] ?? "UNKNOWN";
		status = session.user ? "AUTHENTICATED" : status;
		const phoneNumber = session.user?.id?.split("@")[0] ?? null;
		return {
			status: session.waStatus !== WAStatus.Unknown ? session.waStatus : status.toLowerCase(),
			phoneNumber,
		};
	}

	static listSessions() {
		return Array.from(WhatsappService.sessions.entries()).map(([id, session]) => ({
			id,
			...WhatsappService.getSessionStatus(session),
		}));
	}

	static getSession(sessionId: string) {
		return WhatsappService.sessions.get(sessionId);
	}

	static async deleteSession(sessionId: string) {
		if (WhatsappService.starting.has(sessionId) || WhatsappService.deletingSessions.has(sessionId)) {
			throw new Error("Session unavailable");
		}
		WhatsappService.deletingSessions.add(sessionId);
		try {
			const session = WhatsappService.sessions.get(sessionId);
			if (session) await session.destroy();
			else {
				const stored = await prisma.session.findFirst({ where: { sessionId }, select: { pkId: true } });
				if (!stored) return false;
				await WhatsappService.deleteSessionData(sessionId);
			}
			return true;
		} finally {
			WhatsappService.deletingSessions.delete(sessionId);
		}
	}

	static sessionExists(sessionId: string) {
		return WhatsappService.sessions.has(sessionId);
	}

	static async validJid(session: Session, jid: string, type: "group" | "number" = "number") {
		try {
			if (type === "number") {
				const results = await session.onWhatsApp(jid);
				const result = results?.[0];
				if (result?.exists) {
					return result.jid;
				} else {
					return null;
				}
			}

			const groupMeta = await session.groupMetadata(jid);
			if (groupMeta.id) {
				return groupMeta.id;
			} else {
				return null;
			}
		} catch (e: Error | unknown) {
			return null;
		}
	}

	static async jidExists(session: Session, jid: string, type: "group" | "number" = "number") {
		const validJid = await this.validJid(session, jid, type);
		return !!validJid;
	}
}

export default WhatsappService;
