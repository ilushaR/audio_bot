import md5 from 'md5';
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

function connectKeyboard(vkId) {
	return keyboard([
		[linkButton(text.buttons.connectTelegram, `${text.links.telegram}?start=${vkId}-${linkHash(vkId)}`)],
	]).inline();
}

function telegramKeyboard() {
	return keyboard([
		[linkButton(text.buttons.openTelegram, text.links.telegram)],
	]).inline();
}

function reply(ctx, message, markup) {
	return ctx.reply(message, null, markup).catch(e => console.error('VK reply failed:', e.message));
}

const response = {
	notMember: ctx => reply(ctx, text.messages.notMember),
	linkTelegram: (ctx, vkId) => reply(ctx, text.messages.linkTelegram, connectKeyboard(vkId)),
	welcome: (ctx, vkId, name) => reply(ctx, text.messages.welcome(name), connectKeyboard(vkId)),
	welcomeBack: (ctx, name) => reply(ctx, text.messages.welcomeBack(name), telegramKeyboard()),
	help: ctx => reply(ctx, text.messages.help),
	accepted: (ctx, count) => reply(ctx, text.messages.accepted(count)),
	playlistAccepted: (ctx, title, count) => reply(ctx, text.messages.playlistAccepted(title, count)),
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
