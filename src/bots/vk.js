import VkBot from 'node-vk-bot-api';
import api from 'node-vk-bot-api/lib/api';
import User from '../database/models/user';
import { getTracks, getPlaylistInfo, searchForTracks, sendTracks, sendPlaylistInfo, getAudiosInfo, VkApiError } from '../track';
import response from '../response/vk';
import { notifyAdmin } from '../alert';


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
		{ $set: { permission: true, ...names }, $setOnInsert: { telegramId: null } },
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

vkBot.event('message_new', async ctx => {
	const vkId = ctx.message.from_id;
	let user;

	try {
		user = await getMember(ctx, vkId);

		if (!user) {
			return response.notMember(ctx);
		}

		if (!user.telegramId) {
			return response.linkTelegram(ctx, vkId);
		}

		const { telegramId } = user;
		const playlistLink = getPlaylistLink(ctx.message);

		if (playlistLink) {
			const { ownerId, playlistId, accessKey, title, photoUrl } = await getPlaylistInfo(playlistLink);
			const tracks = await getTracks({ owner_id: ownerId, playlist_id: playlistId, access_key: accessKey });

			if (!tracks.length) {
				return response.emptyPlaylist(ctx);
			}

			response.playlistAccepted(ctx, title, tracks.length);
			await sendPlaylistInfo({ title, photoUrl }, telegramId);

			return response.done(ctx, user.name, await sendTracks(tracks, telegramId));
		}

		const attachments = (ctx.message.attachments || []).filter(attachment => attachment.type === 'audio');
		searchForTracks(ctx.message, attachments);

		if (!attachments.length) {
			return response.help(ctx);
		}

		response.accepted(ctx, attachments.length);

		const audios = await getAudiosInfo(attachments);

		return response.done(ctx, user.name, await sendTracks(audios, telegramId));
	} catch (e) {
		console.log(e);

		if (e instanceof VkApiError && e.code === 5) {
			return response.serviceDown(ctx);
		}

		notifyAdmin('vk_message', `ошибка при обработке сообщения: ${e.message}`.slice(0, 1000));

		return response.error(ctx);
	}
});


vkBot.event('message_event', async ctx => {
	const { name, telegramId } = ctx.message.payload;
	const vkId = ctx.message.user_id;

	const tracks = await getTracks({ owner_id: vkId });

	response.done(ctx, name, await sendTracks(tracks, telegramId));
});

vkBot.event('group_join', async (ctx) => {
	const vkId = ctx.message.user_id;

	try {
		const user = await upsertMember(vkId);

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
