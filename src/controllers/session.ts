import { logger } from "@/utils";
import WhatsappService from "@/whatsapp/service";
import type { RequestHandler } from "express";

export const list: RequestHandler = (req, res) => {
	res.status(200).json(WhatsappService.listSessions());
};

export const find: RequestHandler = (req, res) =>
	res.status(200).json({ message: "Session found" });

export const status: RequestHandler = (req, res) => {
	const session = WhatsappService.getSession(req.params.sessionId)!;
	res.status(200).json(WhatsappService.getSessionStatus(session));
};

export const add: RequestHandler = async (req, res) => {
	const {
		sessionId,
		pairingCode,
		phoneNumber,
		webhookUrl,
		readIncomingMessages,
		...socketConfig
	} = req.body;

	if (WhatsappService.sessionExists(sessionId))
		return res.status(400).json({ error: "Session already exists" });
	WhatsappService.createSession({
		sessionId,
		res,
		pairingCode,
		phoneNumber,
		webhookUrl,
		readIncomingMessages,
		socketConfig,
	});
};

export const addSSE: RequestHandler = async (req, res) => {
	const { sessionId } = req.params;
	res.writeHead(200, {
		"Content-Type": "text/event-stream",
		"Cache-Control": "no-cache",
		Connection: "keep-alive",
	});

	if (WhatsappService.sessionExists(sessionId)) {
		res.write(`data: ${JSON.stringify({ error: "Session already exists" })}\n\n`);
		res.end();
		return;
	}
	WhatsappService.createSession({ sessionId, res, SSE: true });
};

export const del: RequestHandler = async (req, res) => {
	try {
		if (!(await WhatsappService.deleteSession(req.params.sessionId))) {
			res.status(404).json({ error: "Session not found" });
			return;
		}
		res.status(200).json({ message: "Session deleted" });
	} catch (error) {
		logger.error({ sessionId: req.params.sessionId, error }, "Session deletion failed");
		res.status(500).json({ error: "Unable to delete session" });
	}
};
