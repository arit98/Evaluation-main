const mongoose = require('mongoose');
const Chat = require('../models/chat.model');
const Message = require('../models/message.model');
const { toMessageDto } = require('../utils/messageDto');
const { emitToUser, isOnline } = require('../socket/realtime');
const { otherParticipant, findChatFor, isId } = require('../utils/chatAccess');

const STATUS_RANK = { sent: 0, delivered: 1, read: 2 };

/**
 * Saves a message and delivers it live.
 *  - `id`: the id the sender's app made up, so the sender, the database and the receiver all use the same one (and a retry
 *    of the same message can't be saved twice)
 *  - the sender's other open apps get `messageSent` (the sending app uses it to show the first tick),
 *    the receiver's apps get `newMessageReceived`
 */
const createMessage = async ({ chat, senderId, id, content = '', attachments = [], type = 'text' }) => {
	const _id = id && mongoose.isValidObjectId(id) ? new mongoose.Types.ObjectId(id) : new mongoose.Types.ObjectId();

	let message = await Message.findById(_id);
	if (message) {
		// A retry of a message that was already saved: nothing new to store, tell the sender again
		if (String(message.sender) !== String(senderId)) throw new Error('Message id already used');
	} else {
		message = await Message.create({ _id, chat: chat._id, sender: senderId, content, attachments, type });
		await Chat.updateOne({ _id: chat._id }, { $set: { lastActivityAt: message.createdAt } });
	}

	const dto = toMessageDto(message);
	const receiverId = otherParticipant(chat, senderId);
	emitToUser(senderId, 'messageSent', dto);
	emitToUser(receiverId, 'newMessageReceived', dto);
	return { message, dto };
};

/** Moves messages forward to `status` (never backwards) and tells their senders. Returns the ids that changed. */
const advanceStatus = async ({ chatId, receiverId, messageIds, status }) => {
	const filter = {
		chat: chatId,
		sender: { $ne: receiverId },
		status: { $in: Object.keys(STATUS_RANK).filter((s) => STATUS_RANK[s] < STATUS_RANK[status]) },
	};
	if (messageIds) filter._id = { $in: messageIds.filter((id) => mongoose.isValidObjectId(id)) };

	const rows = await Message.find(filter, { _id: 1, sender: 1 }).lean();
	if (!rows.length) return [];
	await Message.updateMany({ _id: { $in: rows.map((r) => r._id) } }, { $set: { status } });

	const bySender = new Map();
	for (const row of rows) {
		const key = String(row.sender);
		bySender.set(key, [...(bySender.get(key) || []), String(row._id)]);
	}
	for (const [senderId, ids] of bySender) {
		emitToUser(senderId, 'messages_status', { chatId: String(chatId), messageIds: ids, status });
	}
	return rows.map((r) => String(r._id));
};

/**
 * Toggles or changes a user's reaction on a message (one reaction per user per message).
 * If the user already has the same emoji, it is removed; otherwise it is set/replaced.
 */
const toggleReaction = async ({ messageId, userId, emoji }) => {
	if (!isId(messageId)) throw new Error('Invalid message id');
	const cleanEmoji = String(emoji ?? '').trim();
	if (cleanEmoji.length > 16) throw new Error('Invalid reaction');

	const message = await Message.findById(messageId);
	if (!message) throw new Error('Message not found');

	const chat = await findChatFor(message.chat, userId);
	if (!chat) throw new Error('Chat not found');

	const existing = (message.reactions || []).find((r) => String(r.user) === String(userId));
	const remaining = (message.reactions || []).filter((r) => String(r.user) !== String(userId));
	if (cleanEmoji && (!existing || existing.emoji !== cleanEmoji)) {
		remaining.push({ user: userId, emoji: cleanEmoji });
	}
	message.reactions = remaining;
	await message.save();

	const reactions = toMessageDto(message).reactions;
	const payload = { chatId: String(chat._id), messageId: String(message._id), reactions };
	emitToUser(userId, 'message_reaction', payload);
	emitToUser(otherParticipant(chat, userId), 'message_reaction', payload);
	return { message, reactions };
};

const editMessage = async ({ messageId, userId, content }) => {
	if (!isId(messageId)) throw new Error('Invalid message id');
	const cleanContent = String(content ?? '').trim();
	if (!cleanContent) throw new Error('Message is empty');
	if (cleanContent.length > 4000) throw new Error('Message is too long');

	const message = await Message.findById(messageId);
	if (!message) throw new Error('Message not found');
	if (String(message.sender) !== String(userId)) throw new Error('Not allowed');
	if (message.deletedAt) throw new Error('Message was deleted');

	const chat = await findChatFor(message.chat, userId);
	if (!chat) throw new Error('Chat not found');

	message.content = cleanContent;
	message.editedAt = new Date();
	await message.save();

	const payload = { chatId: String(chat._id), messageId: String(message._id), content: message.content, editedAt: message.editedAt };
	emitToUser(userId, 'message_edited', payload);
	emitToUser(otherParticipant(chat, userId), 'message_edited', payload);
	return payload;
};

const deleteMessage = async ({ messageId, userId }) => {
	if (!isId(messageId)) throw new Error('Invalid message id');
	const message = await Message.findById(messageId);
	if (!message) throw new Error('Message not found');
	if (String(message.sender) !== String(userId)) throw new Error('Not allowed');

	const chat = await findChatFor(message.chat, userId);
	if (!chat) throw new Error('Chat not found');

	message.content = '';
	message.attachments = [];
	message.deletedAt = new Date();
	await message.save();

	const payload = { chatId: String(chat._id), messageId: String(message._id), deletedAt: message.deletedAt };
	emitToUser(userId, 'message_deleted', payload);
	emitToUser(otherParticipant(chat, userId), 'message_deleted', payload);
	return payload;
};

module.exports = { createMessage, advanceStatus, toggleReaction, editMessage, deleteMessage, isOnline };
