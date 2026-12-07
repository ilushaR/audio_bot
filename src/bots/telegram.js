import TelegramBot from 'node-telegram-bot-api';
import User from '../database/models/user';
import { linkHash } from '../response/vk';
import text from '../text';

const telegramBot = new TelegramBot(process.env.TELEGRAM_TOKEN, {
	polling: true,
	request: process.env.PROXY_URL ? { proxy: process.env.PROXY_URL } : undefined,
});

const vkKeyboard = {
	reply_markup: JSON.stringify({
		inline_keyboard: [
			[{ text: text.buttons.openVk, url: text.links.vkMessage }],
		],
	}),
};

function send(chatId, message) {
	return telegramBot
		.sendMessage(chatId, message, vkKeyboard)
		.catch(e => console.error('Telegram reply failed:', e.message));
}

telegramBot.onText(/^\/start(?:\s+(\S+))?$/, async (msg, match) => {
	const telegramId = msg.chat.id;
	const code = match[1];

	if (!code) {
		return send(telegramId, text.messages.tgStart);
	}

	const [vkId, hash] = code.split('-');

	if (!/^\d+$/.test(vkId) || linkHash(vkId) !== hash) {
		return send(telegramId, text.messages.tgBadLink);
	}

	try {
		await User.updateOne({ vkId: Number(vkId) }, { $set: { telegramId } }, { upsert: true });
	} catch (e) {
		console.error(e);

		return send(telegramId, text.messages.error);
	}

	return send(telegramId, text.messages.tgLinked);
});

telegramBot.on('message', (msg) => {
	if (msg.chat.type !== 'private' || (msg.text && msg.text.startsWith('/start'))) {
		return;
	}

	send(msg.chat.id, text.messages.tgHelp);
});

export default telegramBot;
