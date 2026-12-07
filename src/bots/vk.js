import VkBot from 'node-vk-bot-api';
import api from 'node-vk-bot-api/lib/api';
import User from '../database/models/user';
import telegramBot from './telegram';
import { getTracks, getPlaylistInfo, searchForTracks, sendTracks, sendPlaylistInfo, getAudiosInfo, VkApiError } from '../track';
import response from '../response/vk';
import { notifyAdmin } from '../alert';

const PENDING_TTL = 24 * 60 * 60 * 1000;
const PROGRESS_FROM = 10;

const vkBot = new VkBot({
	token: process.env.VK_TOKEN,
	confirmation: process.env.VK_CONFIRMATION,
});

async function getVkName(vkId) {
	const { first_name: name, last_name: surname } = (await api('users.get', {
		user_ids: vkId,
		access_token: process.env.VK_TOKEN,
	})).response[0];

	return { name, surname };
}

async function isGroupMember(groupId, vkId) {
	const { response: member } = await api('groups.isMember', {
		group_id: groupId,
		user_id: vkId,
		access_token: process.env.VK_TOKEN,
	});

	return member === 1;
}

async function upsertMember(vkId) {
	const existing = await User.findOne({ vkId });
	const names = existing && existing.name ? {} : await getVkName(vkId);

	return User.findOneAndUpdate(
		{ vkId },
		{ $set: { permission: true, ...names }, $setOnInsert: { telegramId: null, joinedAt: new Date() } },
		{ upsert: true, new: true },
	);
}

async function getMember(ctx, vkId) {
	const user = await User.findOne({ vkId });

	if (user && user.permission) {
		return user;
	}

	if (!(await isGroupMember(ctx.groupId, vkId))) {
		return null;
	}

	return upsertMember(vkId);
}

function getPlaylistLink(message) {
	const link = (message.attachments || []).find(attachment => attachment.type === 'link');

	return link && /audio_playlist|\/music\/(playlist|album)\//.test(link.link.url) ? link.link.url : null;
}

function getRequest(message) {
	const playlistLink = getPlaylistLink(message);

	if (playlistLink) {
		return { playlistLink };
	}

	const attachments = (message.attachments || []).filter(attachment => attachment.type === 'audio');
	searchForTracks(message, attachments);

	if (!attachments.length) {
		return null;
	}

	return {
		audios: attachments.map(({ audio }) => ({
			audio: {
				owner_id: audio.owner_id,
				id: audio.id,
				access_key: audio.access_key,
				release_audio_id: audio.release_audio_id,
				artist: audio.artist,
				title: audio.title,
				duration: audio.duration,
			},
		})),
	};
}

function contextFor(vkId) {
	return { reply: (...args) => vkBot.sendMessage(vkId, ...args) };
}

async function recordUsage(vkId, { sent, failed }) {
	const now = new Date();

	try {
		if (sent) {
			await User.updateOne({ vkId, firstTrackAt: { $exists: false } }, { $set: { firstTrackAt: now } });
		}

		await User.updateOne({ vkId }, { $set: { lastTrackAt: now }, $inc: { tracksSent: sent, tracksFailed: failed.length } });
	} catch (e) {
		console.error('Usage record failed:', e.message);
	}
}

async function processRequest(ctx, user, request, afterLink) {
	const { vkId, telegramId } = user;
	let tracks;
	let title;
	let messageId;

	if (request.playlistLink) {
		const playlist = await getPlaylistInfo(request.playlistLink);
		const { tracks: playlistTracks, total } = await getTracks({ owner_id: playlist.ownerId, playlist_id: playlist.playlistId, access_key: playlist.accessKey });

		if (!playlistTracks.length) {
			return response.emptyPlaylist(ctx);
		}

		tracks = playlistTracks;
		title = playlist.title;
		messageId = await response.playlistAccepted(ctx, title, tracks.length, total, afterLink);
		await sendPlaylistInfo(playlist, telegramId);
	} else {
		messageId = await response.accepted(ctx, request.audios.length, afterLink);
		tracks = await getAudiosInfo(request.audios);
	}

	const onProgress = tracks.length > PROGRESS_FROM
		? (sent, total) => response.progress(vkId, messageId, title, sent, total)
		: undefined;
	const result = await sendTracks(tracks, telegramId, { onProgress });

	await recordUsage(vkId, result);

	return response.done(ctx, user.name, result);
}

async function handleRequest(ctx, user, request, afterLink = false) {
	try {
		return await processRequest(ctx, user, request, afterLink);
	} catch (e) {
		console.log(e);

		if (e instanceof VkApiError && e.code === 5) {
			return response.serviceDown(ctx);
		}

		notifyAdmin('vk_message', `ошибка при обработке сообщения: ${e.message}`.slice(0, 1000));

		return response.error(ctx);
	}
}

vkBot.event('message_new', async ctx => {
	const vkId = ctx.message.from_id;

	try {
		const user = await getMember(ctx, vkId);

		if (!user) {
			return response.notMember(ctx);
		}

		const request = getRequest(ctx.message);

		if (!user.telegramId) {
			if (request) {
				await User.updateOne({ vkId }, { $set: { pending: { ...request, createdAt: new Date() } } });
			}

			return response.linkTelegram(ctx, vkId, !!request);
		}

		if (!request) {
			return response.help(ctx);
		}

		return handleRequest(ctx, user, request);
	} catch (e) {
		console.log(e);
		notifyAdmin('vk_message', `ошибка при обработке сообщения: ${e.message}`.slice(0, 1000));

		return response.error(ctx);
	}
});

telegramBot.on('vk_linked', async ({ vkId }) => {
	const ctx = contextFor(vkId);

	try {
		const user = await User.findOneAndUpdate({ vkId }, { $unset: { pending: 1 } });
		const pending = user && user.pending;

		if (!pending || Date.now() - new Date(pending.createdAt).getTime() > PENDING_TTL) {
			return response.linked(ctx);
		}

		return handleRequest(ctx, user, pending, true);
	} catch (e) {
		console.log(e);
	}
});

vkBot.event('message_event', async ctx => {
	const { name, telegramId } = ctx.message.payload;
	const vkId = ctx.message.user_id;

	const { tracks } = await getTracks({ owner_id: vkId });

	response.done(ctx, name, await sendTracks(tracks, telegramId));
});

vkBot.event('group_join', async (ctx) => {
	const vkId = ctx.message.user_id;

	try {
		const user = await upsertMember(vkId);
		await User.updateOne({ vkId, joinedAt: { $exists: false } }, { $set: { joinedAt: new Date() } });

		if (user.telegramId) {
			return response.welcomeBack(ctx, user.name);
		}

		return response.welcome(ctx, vkId, user.name);
	} catch (e) {
		console.log(e);
	}
});

vkBot.event('group_leave', async (ctx) => {
	const vkId = ctx.message.user_id;
	await User.updateOne({ vkId }, { $set: { permission: false } });
});

export default vkBot;
