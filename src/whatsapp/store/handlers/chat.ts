import { type BaileysEventEmitter } from "baileys";
import type { BaileysEventHandler, MakeTransformedPrisma } from "@/types";
import { transformPrisma, logger, emitEvent } from "@/utils";
import { prisma } from "@/config/database";
import { PrismaClientKnownRequestError } from "@prisma/client/runtime/library";
import type { Chat } from "@prisma/client";

export default function chatHandler(sessionId: string, event: BaileysEventEmitter) {
	const model = prisma.chat;
	let listening = false;

	const set: BaileysEventHandler<"messaging-history.set"> = async ({ chats, isLatest }) => {
		try {
			await prisma.$transaction(async (tx) => {
				if (isLatest) await tx.chat.deleteMany({ where: { sessionId } });

				const existingIds = (
					await tx.chat.findMany({
						select: { id: true },
						where: { id: { in: chats.map((c) => c.id).filter((id): id is string => id != null) }, sessionId },
					})
				).map((i) => i.id);
				const processedChats = chats
					.filter((c) => c.id != null && !existingIds.includes(c.id))
					.map((c) => ({
						...(transformPrisma(c) as MakeTransformedPrisma<Chat>),
						sessionId,
					}));
				const chatsAdded = (
					await tx.chat.createMany({
						data: processedChats,
					})
				).count;

				logger.info({ chatsAdded }, "Synced chats");
				emitEvent("chats.set", sessionId, { chats: processedChats });
			}, { maxWait: 15_000, timeout: 120_000 });
		} catch (e: any) {
			logger.error(e, "An error occured during chats set");
			emitEvent(
				"chats.set",
				sessionId,
				undefined,
				"error",
				`An error occured during chats set: ${e.message}`,
			);
		}
	};

	const upsert: BaileysEventHandler<"chats.upsert"> = async (chats) => {
		try {
			const byId = new Map<string, MakeTransformedPrisma<Chat>>();
			for (const c of chats) {
				const data = transformPrisma(c) as MakeTransformedPrisma<Chat>;
				if (!data.id) continue;
				byId.set(data.id, data);
			}

			if (byId.size === 0) return;

			const upsertData = Array.from(byId.values());
			const upsertPromises = upsertData.map((data) =>
				model.upsert({
					select: { pkId: true },
					create: { ...data, sessionId },
					update: data,
					where: { sessionId_id: { id: data.id, sessionId } },
				}),
			);

			const settled = await Promise.allSettled(upsertPromises);
			const failed = settled.filter(
				(r): r is PromiseRejectedResult => r.status === "rejected",
			);
			if (failed.length) {
				logger.error(
					{
						failed: failed.length,
						reasons: failed.slice(0, 3).map((f) => String(f.reason)),
					},
					"Some chats upserts failed",
				);
				emitEvent(
					"chats.upsert",
					sessionId,
					undefined,
					"error",
					`An error occured during chats upsert: ${failed.length} chat(s) failed to persist`,
				);
			}

			const results = settled.reduce<MakeTransformedPrisma<Chat>[]>(
				(successful, result, index) => {
					if (result.status === "fulfilled") successful.push(upsertData[index]);
					return successful;
				},
				[],
			);
			if (results.length) emitEvent("chats.upsert", sessionId, { chats: results });
		} catch (e: any) {
			logger.error(e, "An error occured during chats upsert");
			emitEvent(
				"chats.upsert",
				sessionId,
				undefined,
				"error",
				`An error occured during chats upsert: ${e.message}`,
			);
		}
	};

	const update: BaileysEventHandler<"chats.update"> = async (updates) => {
		for (const update of updates) {
			try {
				const data = transformPrisma(update) as MakeTransformedPrisma<Chat>;


				const existingChat = await model.findUnique({
					where: { sessionId_id: { id: update.id!, sessionId } },
				});

				if (!existingChat) {
					logger.info({ update }, "Chat not found, skipping update");
					continue;
				}

				await model.update({
					select: { pkId: true },
					data: {
						...data,
						unreadCount:
							typeof data.unreadCount === "number"
								? data.unreadCount > 0
									? { increment: data.unreadCount }
									: { set: data.unreadCount }
								: undefined,
					},
					where: { sessionId_id: { id: update.id!, sessionId } },
				});
				emitEvent("chats.update", sessionId, { chats: data });
			} catch (e: any) {
				if (e instanceof PrismaClientKnownRequestError && e.code === "P2025") {
					return logger.info({ update }, "Got update for non existent chat");
				}

				// Emit event error
				emitEvent(
					"chats.update",
					sessionId,
					undefined,
					"error",
					`An error occurred during chat update: ${e.message}`,
				);
				logger.error(e, "An error occurred during chat update");
			}
		}
	};

	const del: BaileysEventHandler<"chats.delete"> = async (ids) => {
		try {
			await model.deleteMany({
				where: { id: { in: ids }, sessionId },
			});
			emitEvent("chats.delete", sessionId, { chats: ids });
		} catch (e: any) {
			logger.error(e, "An error occured during chats delete");
			emitEvent(
				"chats.delete",
				sessionId,
				undefined,
				"error",
				`An error occured during chats delete: ${e.message}`,
			);
		}
	};

	const listen = () => {
		if (listening) return;

		event.on("messaging-history.set", set);
		event.on("chats.upsert", upsert);
		event.on("chats.update", update);
		event.on("chats.delete", del);
		listening = true;
	};

	const unlisten = () => {
		if (!listening) return;

		event.off("messaging-history.set", set);
		event.off("chats.upsert", upsert);
		event.off("chats.update", update);
		event.off("chats.delete", del);
		listening = false;
	};

	return { listen, unlisten };
}
