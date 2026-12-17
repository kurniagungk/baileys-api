import type { BaileysEventEmitter, MessageUserReceipt, proto, WAMessageKey } from "baileys";
import { jidNormalizedUser, toNumber } from "baileys";
import type { BaileysEventHandler, MakeTransformedPrisma } from "@/types";
import { transformPrisma, logger, emitEvent, resetUnreadCount } from "@/utils";
import { prisma } from "@/config/database";
import { Prisma, type Message } from "@prisma/client";

const messageFields = Prisma.dmmf.datamodel.models
	.find(({ name }) => name === "Message")!.fields.filter(({ name }) => name !== "pkId");

function transformMessage(data: Partial<proto.IWebMessageInfo>): Omit<MakeTransformedPrisma<Message>, "pkId"> {
	const transformed = transformPrisma(data);
	return Object.fromEntries(
		messageFields
			.filter(({ name }) => Object.prototype.hasOwnProperty.call(transformed, name))
			.map(({ name, type }) => {
				const value = transformed[name as keyof typeof transformed];
				return [name, type === "Json" ? JSON.parse(JSON.stringify(value)) : value];
			}),
	) as Omit<MakeTransformedPrisma<Message>, "pkId">;
}

const getKeyAuthor = (key: WAMessageKey | undefined | null) =>
	(key?.fromMe ? "me" : key?.participant || key?.remoteJid) || "";

// Default Prisma timeout (5s) terlalu ketat saat banyak sesi menulis bersamaan.
const txOptions = { maxWait: 15_000, timeout: 30_000 };
const historyTxOptions = { maxWait: 15_000, timeout: 120_000 };

export default function messageHandler(sessionId: string, event: BaileysEventEmitter) {
	const model = prisma.message;
	let listening = false;

	const set: BaileysEventHandler<"messaging-history.set"> = async ({ messages, isLatest }) => {
		try {
			await prisma.$transaction(async (tx) => {
				if (isLatest) await tx.message.deleteMany({ where: { sessionId } });

				const processedMessages = messages.map((message) => ({
					...transformMessage(message),
					remoteJid: message.key.remoteJid!,
					id: message.key.id!,
					sessionId,
				}));
				await tx.message.createMany({
					data: processedMessages,
					skipDuplicates: true,
				});
				emitEvent("messages.upsert", sessionId, { messages: processedMessages });
			}, historyTxOptions);
			logger.info({ messages: messages.length }, "Synced messages");
		} catch (e: any) {
			logger.error(e, "An error occured during messages set");
			emitEvent(
				"messages.upsert",
				sessionId,
				undefined,
				"error",
				`An error occured during messages set: ${e.message}`,
			);
		}
	};

	const upsert: BaileysEventHandler<"messages.upsert"> = async ({ messages, type }) => {
		switch (type) {
			case "append":
			case "notify":
				for (const message of messages) {
					try {
						const jid = jidNormalizedUser(message.key.remoteJid!);
						const data = transformMessage(message);

						await model.upsert({
							select: { pkId: true },
							create: {
								...data,
								remoteJid: jid,
								id: message.key.id!,
								sessionId,
							},
							update: { ...data },
							where: {
								sessionId_remoteJid_id: {
									remoteJid: jid,
									id: message.key.id!,
									sessionId,
								},
							},
						});
						emitEvent("messages.upsert", sessionId, { messages: data });

						const chatExists =
							(await prisma.chat.count({ where: { id: jid, sessionId } })) > 0;
						if (type === "notify" && !chatExists) {
							event.emit("chats.upsert", [
								{
									id: jid,
									conversationTimestamp: toNumber(message.messageTimestamp),
									unreadCount: 1,
								},
							]);
						}
					} catch (e: any) {
						logger.error(e, "An error occured during message upsert");
						emitEvent(
							"messages.upsert",
							sessionId,
							undefined,
							"error",
							`An error occured during message upsert: ${e.message}`,
						);
					}
				}
				break;
		}
	};

	const update: BaileysEventHandler<"messages.update"> = async (updates) => {
		for (const { update, key } of updates) {
			const { id, remoteJid } = key;
			if (!id || !remoteJid) {
				logger.info({ key }, "Message key is incomplete");
				continue;
			}
			try {
				await prisma.$transaction(async (tx) => {
					let prevData = await tx.message.findFirst({
						where: { id, remoteJid, sessionId },
					});
					const normalizedJid = jidNormalizedUser(remoteJid);
					if (!prevData && normalizedJid && normalizedJid !== remoteJid) {
						prevData = await tx.message.findFirst({
							where: { id, remoteJid: normalizedJid, sessionId },
						});
					}
					if (!prevData) {
						return logger.debug({ update }, "Got update for non existent message");
					}

					const identity = { id: prevData.id, remoteJid: prevData.remoteJid, sessionId };
					const previousKey = prevData.key as WAMessageKey;
					// A revoke update can carry the protocol message key rather than the target key.
					const keyUpdate = update.key?.id && update.key.id !== identity.id ? undefined : update.key;
					const storedKey = { ...key, ...previousKey, ...keyUpdate, id: identity.id, remoteJid: identity.remoteJid };
					const data = { ...prevData, ...update, key: storedKey } as proto.IWebMessageInfo;
					const processedMessage = {
						...transformMessage(data),
						...identity,
					};
					// upsert, bukan delete+create: baris bisa terhapus konkuren (P2025).
					const saved = await tx.message.upsert({
						select: { pkId: true },
						create: processedMessage,
						update: { ...transformMessage(update), ...identity, key: processedMessage.key },
						where: { sessionId_remoteJid_id: identity },
					});

					// Gunakan utilitas agar tidak duplikat kode
					await resetUnreadCount(sessionId, identity.remoteJid, tx.chat);

					emitEvent("messages.update", sessionId, { messages: { ...processedMessage, pkId: saved.pkId } });
				}, txOptions);
			} catch (e: any) {
				logger.error({ err: e, sessionId, key }, "An error occured during message update");
				emitEvent(
					"messages.update",
					sessionId,
					undefined,
					"error",
					`An error occured during message update: ${e.message}`,
				);
			}
		}
	};

	const del: BaileysEventHandler<"messages.delete"> = async (item) => {
		try {
			if ("all" in item) {
				await prisma.message.deleteMany({ where: { remoteJid: item.jid, sessionId } });
				emitEvent("messages.delete", sessionId, { message: item });
				return;
			}

			const jid = item.keys[0].remoteJid!;
			await prisma.message.deleteMany({
				where: { id: { in: item.keys.map((k) => k.id!) }, remoteJid: jid, sessionId },
			});
			emitEvent("messages.delete", sessionId, { message: item });
		} catch (e: any) {
			logger.error(e, "An error occured during message delete");
			emitEvent(
				"messages.delete",
				sessionId,
				undefined,
				"error",
				`An error occured during message delete: ${e.message}`,
			);
		}
	};

	const updateReceipt: BaileysEventHandler<"message-receipt.update"> = async (updates) => {
		for (const { key, receipt } of updates) {
			try {
				await prisma.$transaction(async (tx) => {
					const message = await tx.message.findFirst({
						select: { userReceipt: true },
						where: { id: key.id!, remoteJid: key.remoteJid!, sessionId },
					});
					if (!message) {
						return logger.debug(
							{ key, receipt },
							"Got receipt update for non existent message",
						);
					}

					let userReceipt = (message.userReceipt ||
						[]) as unknown as MessageUserReceipt[];
					const recepient = userReceipt.find((m) => m.userJid === receipt.userJid);

					if (recepient) {
						userReceipt = [
							...userReceipt.filter((m) => m.userJid !== receipt.userJid),
							receipt,
						];
					} else {
						userReceipt.push(receipt);
					}

					await tx.message.update({
						select: { pkId: true },
						data: transformMessage({ userReceipt }),
						where: {
							sessionId_remoteJid_id: {
								id: key.id!,
								remoteJid: key.remoteJid!,
								sessionId,
							},
						},
					});
					emitEvent("message-receipt.update", sessionId, { message: { key, receipt } });
				}, txOptions);
			} catch (e: any) {
				logger.error(e, "An error occured during message receipt update");
				emitEvent(
					"message-receipt.update",
					sessionId,
					undefined,
					"error",
					`An error occured during message receipt update: ${e.message}`,
				);
			}
		}
	};

	const updateReaction: BaileysEventHandler<"messages.reaction"> = async (reactions) => {
		for (const { key, reaction } of reactions) {
			try {
				await prisma.$transaction(async (tx) => {
					const message = await tx.message.findFirst({
						select: { reactions: true },
						where: { id: key.id!, remoteJid: key.remoteJid!, sessionId },
					});
					if (!message) {
						return logger.debug(
							{ key, reaction },
							"Got reaction update for non existent message",
						);
					}

					const authorID = getKeyAuthor(reaction.key);
					const reactions = ((message.reactions || []) as proto.IReaction[]).filter(
						(r) => getKeyAuthor(r.key) !== authorID,
					);

					if (reaction.text) reactions.push(reaction);
					await tx.message.update({
						select: { pkId: true },
						data: transformMessage({ reactions }),
						where: {
							sessionId_remoteJid_id: {
								id: key.id!,
								remoteJid: key.remoteJid!,
								sessionId,
							},
						},
					});
					emitEvent("messages.reaction", sessionId, { message: { key, reaction } });
				}, txOptions);
			} catch (e: any) {
				logger.error(e, "An error occured during message reaction update");
				emitEvent(
					"messages.reaction",
					sessionId,
					undefined,
					"error",
					`An error occured during message reaction update: ${e.message}`,
				);
			}
		}
	};

	const listen = () => {
		if (listening) return;

		event.on("messaging-history.set", set);
		event.on("messages.upsert", upsert);
		event.on("messages.update", update);
		event.on("messages.delete", del);
		event.on("message-receipt.update", updateReceipt);
		event.on("messages.reaction", updateReaction);
		listening = true;
	};

	const unlisten = () => {
		if (!listening) return;

		event.off("messaging-history.set", set);
		event.off("messages.upsert", upsert);
		event.off("messages.update", update);
		event.off("messages.delete", del);
		event.off("message-receipt.update", updateReceipt);
		event.off("messages.reaction", updateReaction);
		listening = false;
	};

	return { listen, unlisten };
}
