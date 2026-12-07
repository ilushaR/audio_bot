import telegramBot, { send } from './telegram';
import User from '../database/models/user';
import Track from '../database/models/track';
import {
	getAudiosInfo,
	getPlaylistInfo,
	getTracks,
	sendPlaylistInfo,
	sendTracks,
	parseVkLinks,
	audioFromRef,
	RETRY_PREFIX,
	VkApiError,
} from '../track';
import text, { statsText } from '../text';
import { recordUsage } from '../usage';
import { notifyAdmin } from '../alert';

const PROGRESS_FROM = 10;
const DAY = 24 * 60 * 60 * 1000;

function sendPlain(chatId, message) {
	return telegramBot.sendMessage(chatId, message).catch((e) => {
		console.error('Telegram reply failed:', e.message);

		return null;
	});
}

function editText(chatId, messageId, message) {
	if (!messageId) {
		return Promise.resolve();
	}

	return telegramBot
		.editMessageText(message, { chat_id: chatId, message_id: messageId })
		.catch(e => console.error('Telegram edit failed:', e.message));
}

function linkedUser(telegramId) {
	return User.findOne({ telegramId }).sort({ linkedAt: -1 });
}

async function processTelegramRequest(chatId, user, request) {
	let tracks;
	let title;
	let status;

	if (request.playlistLink) {
		const playlist = await getPlaylistInfo(request.playlistLink);
		const { tracks: playlistTracks, total } = await getTracks({ owner_id: playlist.ownerId, playlist_id: playlist.playlistId, access_key: playlist.accessKey });

		if (!playlistTracks.length) {
			return sendPlain(chatId, text.messages.emptyPlaylist);
		}

		tracks = playlistTracks;
		title = playlist.title;
		status = await sendPlain(chatId, text.messages.tgPlaylistAccepted(title, tracks.length, total));
		await sendPlaylistInfo(playlist, chatId);
	} else {
		status = await sendPlain(chatId, text.messages.tgAccepted(request.audios.length));
		tracks = await getAudiosInfo(request.audios);
	}

	const messageId = status && status.message_id;
	const onProgress = tracks.length > PROGRESS_FROM
		? (sent, total) => editText(chatId, messageId, text.messages.progress(title, sent, total))
		: undefined;
	const result = await sendTracks(tracks, chatId, { onProgress });

	await recordUsage(user.vkId, result);

	return editText(chatId, messageId, text.messages.tgDone(result.sent, result.total));
}

async function handleLinks(msg, request) {
	const chatId = msg.chat.id;
	const user = await linkedUser(chatId);

	if (!user) {
		return send(chatId, text.messages.tgNotLinked);
	}

	if (!user.permission) {
		return send(chatId, text.messages.notMember);
	}

	try {
		return await processTelegramRequest(chatId, user, request);
	} catch (e) {
		console.log(e);

		if (e instanceof VkApiError && e.code === 5) {
			return sendPlain(chatId, text.messages.serviceDown);
		}

		notifyAdmin('tg_message', `ошибка при обработке ссылки в Telegram: ${e.message}`.slice(0, 1000));

		return sendPlain(chatId, text.messages.error);
	}
}

function messageText(msg) {
	const urls = [...(msg.entities || []), ...(msg.caption_entities || [])]
		.filter(entity => entity.type === 'text_link')
		.map(entity => entity.url);

	return [msg.text, msg.caption, ...urls].filter(Boolean).join(' ');
}

telegramBot.onText(/^\/help/, msg => send(msg.chat.id, text.messages.tgHelp));

telegramBot.onText(/^\/stop/, async (msg) => {
	const { modifiedCount } = await User.updateMany({ telegramId: msg.chat.id }, { $set: { telegramId: null } });

	return send(msg.chat.id, modifiedCount ? text.messages.tgStopped : text.messages.tgNothingToStop);
});

telegramBot.onText(/^\/stats/, async (msg) => {
	if (String(msg.chat.id) !== String(process.env.ADMIN_TELEGRAM_ID)) {
		return send(msg.chat.id, text.messages.tgHelp);
	}

	const since = days => ({ $gte: new Date(Date.now() - days * DAY) });
	const [users, linked, totals, cached] = await Promise.all([
		User.countDocuments(),
		User.countDocuments({ telegramId: { $ne: null } }),
		User.aggregate([{ $group: { _id: null, sent: { $sum: '$tracksSent' }, failed: { $sum: '$tracksFailed' } } }]),
		Track.countDocuments(),
	]);
	const periods = await Promise.all([7, 30].map(async days => ({
		days,
		joined: await User.countDocuments({ joinedAt: since(days) }),
		newlyLinked: await User.countDocuments({ linkedAt: since(days) }),
		firstTrack: await User.countDocuments({ firstTrackAt: since(days) }),
		active: await User.countDocuments({ lastTrackAt: since(days) }),
	})));

	return sendPlain(msg.chat.id, statsText({
		users,
		linked,
		tracksSent: totals[0] ? totals[0].sent : 0,
		tracksFailed: totals[0] ? totals[0].failed : 0,
		cached,
		periods,
	}));
});

telegramBot.on('callback_query', async (query) => {
	const chatId = query.message && query.message.chat.id;

	if (!chatId || !query.data || !query.data.startsWith(RETRY_PREFIX)) {
		return telegramBot.answerCallbackQuery(query.id).catch(() => {});
	}

	await telegramBot.answerCallbackQuery(query.id, { text: text.messages.retrying }).catch(() => {});
	await telegramBot.editMessageReplyMarkup({ inline_keyboard: [] }, { chat_id: chatId, message_id: query.message.message_id }).catch(() => {});

	try {
		const tracks = await getAudiosInfo([audioFromRef(query.data.slice(RETRY_PREFIX.length))]);
		const result = await sendTracks(tracks, chatId);
		const user = await linkedUser(chatId);

		if (user) {
			await recordUsage(user.vkId, result);
		}

		if (result.sent) {
			await editText(chatId, query.message.message_id, text.messages.retried(tracks[0]));
		}
	} catch (e) {
		console.log(e);
		await sendPlain(chatId, e instanceof VkApiError && e.code === 5 ? text.messages.serviceDown : text.messages.error);
	}
});

telegramBot.on('message', (msg) => {
	if (msg.chat.type !== 'private' || (msg.text && /^\/(start|help|stop|stats)/.test(msg.text))) {
		return;
	}

	const request = parseVkLinks(messageText(msg));

	if (request) {
		return handleLinks(msg, request);
	}

	return send(msg.chat.id, text.messages.tgHelp);
});
