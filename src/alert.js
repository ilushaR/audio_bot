import telegramBot from './bots/telegram';

const ALERT_INTERVAL = 3 * 60 * 60 * 1000;
const lastSent = new Map();

export function notifyAdmin(key, message) {
	const adminId = process.env.ADMIN_TELEGRAM_ID;

	if (!adminId) {
		return;
	}

	const now = Date.now();

	if (now - (lastSent.get(key) || 0) < ALERT_INTERVAL) {
		return;
	}

	lastSent.set(key, now);

	telegramBot
		.sendMessage(adminId, `⚠️ audio_bot: ${message}`.slice(0, 4000))
		.catch(e => console.error('Admin alert failed:', e.message));
}
