import User from './database/models/user';

export async function recordUsage(vkId, { sent, failed }) {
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
