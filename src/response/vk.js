import md5 from 'md5';
import api from 'node-vk-bot-api/lib/api';
import text from '../text';
import { keyboard, button } from 'node-vk-bot-api/lib/markup';

export function linkHash(vkId) {
	return md5(vkId + process.env.SALT).substr(0, 10);
}

function linkButton(label, link) {
	return button({
		action: {
			type: 'open_link',
			link,
			label,
			payload: JSON.stringify({ url: link }),
		},
	});
}

function singleButton(label, link) {
	return keyboard([[linkButton(label, link)]]).inline();
}

const connectKeyboard = vkId => singleButton(text.buttons.connectTelegram, `${text.links.telegram}?start=${vkId}-${linkHash(vkId)}`);
const telegramKeyboard = () => singleButton(text.buttons.openTelegram, text.links.telegram);
const groupKeyboard = () => singleButton(text.buttons.joinGroup, text.links.vkGroup);
const menuKeyboard = () => keyboard([
	[button(text.buttons.help, 'secondary', { command: 'help' })],
	[linkButton(text.buttons.openTelegram, text.links.telegram)],
]);

function reply(ctx, message, markup) {
	return ctx.reply(message, null, markup).catch(e => console.error('VK reply failed:', e.message));
}

const intro = afterLink => (afterLink ? text.messages.linkedPrefix : '');

const response = {
	notMember: ctx => reply(ctx, text.messages.notMember, groupKeyboard()),
	linkTelegram: (ctx, vkId, pending) => reply(ctx, pending ? text.messages.linkTelegramPending : text.messages.linkTelegram, connectKeyboard(vkId)),
	welcome: (ctx, vkId, name) => reply(ctx, text.messages.welcome(name), connectKeyboard(vkId)),
	welcomeBack: (ctx, name) => reply(ctx, text.messages.welcomeBack(name), telegramKeyboard()),
	linked: ctx => reply(ctx, text.messages.linked, telegramKeyboard()),
	help: ctx => reply(ctx, text.messages.help, menuKeyboard()),
	accepted: (ctx, count, afterLink) => reply(ctx, intro(afterLink) + text.messages.accepted(count), menuKeyboard()),
	playlistAccepted: (ctx, title, count, total, afterLink) => reply(ctx, intro(afterLink) + text.messages.playlistAccepted(title, count, total), menuKeyboard()),
	progress: (peerId, messageId, title, sent, total) => {
		if (!messageId) {
			return Promise.resolve();
		}

		return api('messages.edit', {
			peer_id: peerId,
			message_id: messageId,
			message: text.messages.progress(title, sent, total),
			access_token: process.env.VK_TOKEN,
			v: '5.131',
		}).catch(e => console.error('VK progress edit failed:', e.message));
	},
	emptyPlaylist: ctx => reply(ctx, text.messages.emptyPlaylist),
	done: (ctx, name, { sent, total, failed }) => {
		const parts = [text.messages.done(name, sent, total)];

		if (failed.length) {
			parts.push(text.messages.failedList(failed));
		}

		return reply(ctx, parts.join('\n\n'), telegramKeyboard());
	},
	serviceDown: ctx => reply(ctx, text.messages.serviceDown),
	error: ctx => reply(ctx, text.messages.error),
};

export default response;
