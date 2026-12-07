import telegramBot from '../bots/telegram';
import {
	createReadStream,
	createWriteStream,
	promises
} from 'fs';
import os from 'os';
import path from 'path';
import { randomUUID } from 'crypto';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { spawn } from 'child_process';
import Track from '../database/models/track';
import text from '../text';
import { notifyAdmin } from '../alert';

const TMP_DIR = path.join(os.tmpdir(), 'audio_bot');
const PREFETCH = 3;
const TELEGRAM_MAX_SIZE = 50 * 1024 * 1024;
const UPLOAD_STATUS_INTERVAL = 4500;

export class VkApiError extends Error {
	constructor(method, error) {
		super(`VK ${method}: ${error.error_code} ${error.error_msg}`);
		this.code = error.error_code;
	}
}

export async function cleanTmpDir() {
	await promises.rm(TMP_DIR, { recursive: true, force: true });
	await promises.mkdir(TMP_DIR, { recursive: true });
}

async function vkAudioRequest(method, params) {
	const query = Object.entries({ ...params, access_token: process.env.AUDIO_TOKEN, v: '5.120' })
		.filter(([, value]) => value !== undefined && value !== null)
		.map(([key, value]) => `${key}=${encodeURIComponent(value)}`)
		.join('&');

	const res = await fetch(`https://api.vk.com/method/${method}?${query}`, {
		method: 'POST',
		headers: {
			'User-Agent': `${process.env.USER_AGENT}`,
		},
	});
	const body = await res.json();

	if (body.error) {
		const error = new VkApiError(method, body.error);

		if (error.code === 5) {
			notifyAdmin('vk_auth', `AUDIO_TOKEN не работает, нужен новый. ${error.message}`);
		}

		throw error;
	}

	return body.response;
}

function getThumb(album) {
	const thumb = album && album.thumb;

	return thumb ? thumb.photo_300 || thumb.photo_270 : undefined;
}

function toTrack(audio) {
	return {
		key: audio.release_audio_id || `${audio.owner_id}_${audio.id}`,
		url: audio.url || undefined,
		artist: audio.artist,
		title: audio.title,
		duration: audio.duration,
		thumb: getThumb(audio.album),
	};
}

export async function getTracks(params) {
	const response = await vkAudioRequest('audio.get', params);
	console.log('audio.get', response.count, 'items');

	return response.items.map(toTrack);
}

export function searchForTracks(obj, tracks) {
	if (obj.reply_message) {
		const filtered = obj.reply_message.attachments.filter(
			(attachment) => attachment.type === 'audio'
		);
		tracks.push(...filtered);
		searchForTracks(obj.reply_message, tracks);
	}

	if (obj.fwd_messages) {
		for (let fwd_msg of obj.fwd_messages) {
			const filtered = fwd_msg.attachments.filter(
				attachment => attachment.type === 'audio'
			);
			tracks.push(...filtered);
			searchForTracks(fwd_msg, tracks);
		}
	}
}

function parsePlaylistLink(link) {
	const match = decodeURIComponent(link).match(/(?:audio_playlist|\/music\/(?:playlist|album)\/)(-?\d+)_(\d+)(?:[_/]([0-9a-z]+))?/i);

	if (!match) {
		throw new Error(`Unsupported playlist link ${link}`);
	}

	return {
		ownerId: match[1],
		playlistId: match[2],
		accessKey: new URL(link).searchParams.get('access_hash') || match[3],
	};
}

export async function getPlaylistInfo(link) {
	const { ownerId, playlistId, accessKey } = parsePlaylistLink(link);
	const response = await vkAudioRequest('audio.getPlaylistById', { owner_id: ownerId, playlist_id: playlistId, access_key: accessKey });

	console.log('audio.getPlaylistById', response.title);
	const photoUrl = response.photo ? response.photo.photo_1200 : text.links.playlistPhoto;
	const mainArtists = (response.main_artists || []).map(artist => artist.name).join(', ');
	const featuredArtists = (response.featured_artists || []).map(artist => artist.name).join(', ');
	const artist = featuredArtists ? `${mainArtists} feat. ${featuredArtists}` : mainArtists;

	return { ownerId, playlistId, accessKey, title: artist ? `${artist} — ${response.title}` : response.title, photoUrl };
}

export async function getAudiosInfo(attachments) {
	const requested = attachments.map(({ audio }) => ({
		id: audio.release_audio_id || `${audio.owner_id}_${audio.id}`,
		artist: audio.artist,
		title: audio.title,
	}));

	const response = await vkAudioRequest('audio.getById', { audios: requested.map(({ id }) => id).join(',') });
	console.log('audio.getById', requested.length, 'requested,', response.length, 'returned');

	const byId = new Map();

	for (const audio of response) {
		byId.set(`${audio.owner_id}_${audio.id}`, audio);

		if (audio.release_audio_id) {
			byId.set(audio.release_audio_id, audio);
		}
	}

	return requested.map(({ id, artist, title }) => {
		const audio = byId.get(id);

		return audio ? toTrack(audio) : { artist, title };
	});
}

function getMp3FromM3u8(url) {
	if (!url.includes('index.m3u8?')) {
		return url;
	}
	if (url.includes('/audios/')) {
		return url.replace(/^(.+?)\/[^/]+?\/audios\/([^/]+)\/.+$/, '$1/audios/$2.mp3');
	} else {
		return url.replace(/^(.+?)\/(p[0-9]+)\/[^/]+?\/([^/]+)\/.+$/, '$1/$2/$3.mp3');
	}
}

function ffmpeg(url, outputArgs) {
	return new Promise((resolve, reject) => {
		const ff = spawn('ffmpeg', [
			'-nostdin',
			'-loglevel', 'error',
			'-reconnect', '1',
			'-reconnect_streamed', '1',
			'-reconnect_delay_max', '5',
			'-headers', 'Referer: https://vk.com/\r\nUser-Agent: Mozilla/5.0\r\n',
			'-i', url,
			'-vn',
			...outputArgs,
		]);

		let stderr = '';
		ff.stderr.on('data', (d) => { stderr += d.toString(); });
		ff.on('error', reject);
		ff.on('close', (code) => {
			code === 0 ? resolve() : reject(new Error(`ffmpeg exited with ${code}\n${stderr}`));
		});
	});
}

async function downloadDirect(url, filepath) {
	const res = await fetch(url);

	if (!res.ok) {
		throw new Error(`HTTP ${res.status} ${url.split('?')[0]}`);
	}

	await pipeline(Readable.fromWeb(res.body), createWriteStream(filepath));
}

async function downloadAudio(url, base) {
	const direct = getMp3FromM3u8(url);

	if (/\.mp3$/.test(new URL(direct).pathname)) {
		try {
			await downloadDirect(direct, `${base}.mp3`);

			return `${base}.mp3`;
		} catch (err) {
			console.warn('Direct download failed, fallback to ffmpeg:', err.message);
		}
	}

	try {
		await ffmpeg(url, ['-c:a', 'copy', '-movflags', '+faststart', '-y', `${base}.m4a`]);

		return `${base}.m4a`;
	} catch (err) {
		console.warn('Copy to m4a failed, re-encoding to mp3:', err.message);
	}

	await ffmpeg(url, ['-acodec', 'libmp3lame', '-b:a', '320k', '-y', `${base}.mp3`]);

	return `${base}.mp3`;
}

async function downloadThumb(url, filepath) {
	try {
		await downloadDirect(url, filepath);

		return filepath;
	} catch (err) {
		console.warn('Thumb download failed:', err.message);

		return undefined;
	}
}

function removeFiles(base) {
	if (!base) {
		return Promise.resolve();
	}

	return Promise.all(['.mp3', '.m4a', '.jpg'].map(ext => promises.rm(`${base}${ext}`, { force: true })));
}

async function getCachedFileId(key) {
	if (!key) {
		return undefined;
	}

	try {
		const cached = await Track.findOne({ key }).lean();

		return cached ? cached.fileId : undefined;
	} catch (e) {
		console.error('Track cache read failed:', e.message);

		return undefined;
	}
}

async function prepareTrack(track, { useCache = true } = {}) {
	if (!track.url) {
		return { reason: text.reasons.unavailable };
	}

	const fileId = useCache ? await getCachedFileId(track.key) : undefined;

	if (fileId) {
		return { fileId };
	}

	const base = path.join(TMP_DIR, `${randomUUID()}-${Date.now()}`);

	try {
		const filepath = await downloadAudio(track.url, base);
		const { size } = await promises.stat(filepath);

		if (size > TELEGRAM_MAX_SIZE) {
			await removeFiles(base);

			return { reason: text.reasons.tooLarge };
		}

		const thumbPath = track.thumb ? await downloadThumb(track.thumb, `${base}.jpg`) : undefined;

		return { base, filepath, thumbPath };
	} catch (e) {
		console.error(e);
		await removeFiles(base);
		notifyAdmin('send_track', `не скачался трек ${track.artist} - ${track.title}: ${e.message}`.slice(0, 1000));

		return { reason: text.reasons.failed };
	}
}

function sendAudioFile(telegramId, filepath, { artist, title, duration, thumbPath }) {
	const extension = path.extname(filepath);
	const [formData] = telegramBot._formatSendData('audio', filepath, {
		filename: `${artist} - ${title}`.replace(/[\\/]/g, ' ') + extension,
		contentType: extension === '.m4a' ? 'audio/mp4' : 'audio/mpeg',
	});
	const qs = { chat_id: telegramId, performer: artist, title };

	if (duration) {
		qs.duration = duration;
	}

	if (thumbPath) {
		formData.thumbnail_file = {
			value: createReadStream(thumbPath),
			options: { filename: 'thumb.jpg', contentType: 'image/jpeg' },
		};
		qs.thumbnail = 'attach://thumbnail_file';
	}

	return telegramBot._request('sendAudio', { qs, formData });
}

function telegramErrorCode(e) {
	return e.code === 'ETELEGRAM' && e.response && e.response.body ? e.response.body.error_code : undefined;
}

function rememberFileId(key, message) {
	if (!key || !message || !message.audio) {
		return;
	}

	Track.updateOne({ key }, { $set: { fileId: message.audio.file_id } }, { upsert: true })
		.catch(e => console.error('Track cache write failed:', e.message));
}

function tellAboutFailure(telegramId, track, reason) {
	return telegramBot
		.sendMessage(telegramId, text.messages.trackFailed(track, reason))
		.catch(err => console.error('Error message failed:', err.message));
}

async function deliverTrack(track, prepared, telegramId) {
	const { artist, title, duration } = track;

	if (prepared.reason) {
		await tellAboutFailure(telegramId, track, prepared.reason);

		return prepared.reason;
	}

	try {
		if (prepared.fileId) {
			try {
				await telegramBot.sendAudio(telegramId, prepared.fileId, { performer: artist, title, duration });

				return null;
			} catch (e) {
				if (telegramErrorCode(e) === 403) {
					throw e;
				}

				console.warn('Cached file_id failed, downloading again:', e.message);

				return deliverTrack(track, await prepareTrack(track, { useCache: false }), telegramId);
			}
		}

		const message = await sendAudioFile(telegramId, prepared.filepath, { artist, title, duration, thumbPath: prepared.thumbPath });
		rememberFileId(track.key, message);

		return null;
	} catch (e) {
		console.error(e);
		const code = telegramErrorCode(e);

		if (code === 403) {
			return text.reasons.failed;
		}

		const reason = code === 413 ? text.reasons.tooLarge : text.reasons.failed;

		if (reason === text.reasons.failed) {
			notifyAdmin('send_track', `не отправился трек ${artist} - ${title}: ${e.message}`.slice(0, 1000));
		}

		await tellAboutFailure(telegramId, track, reason);

		return reason;
	} finally {
		await removeFiles(prepared.base);
	}
}

function keepUploadStatus(telegramId) {
	const show = () => telegramBot.sendChatAction(telegramId, 'upload_document').catch(() => {});
	show();
	const timer = setInterval(show, UPLOAD_STATUS_INTERVAL);

	return () => clearInterval(timer);
}

export async function sendTracks(tracks, telegramId) {
	const prepared = [];
	const start = (i) => {
		if (i < tracks.length && !prepared[i]) {
			prepared[i] = prepareTrack(tracks[i]).catch(e => {
				console.error(e);

				return { reason: text.reasons.failed };
			});
		}
	};
	const failed = [];
	const stopStatus = keepUploadStatus(telegramId);

	try {
		for (let i = 0; i < PREFETCH; i++) {
			start(i);
		}

		for (let i = 0; i < tracks.length; i++) {
			const ready = await prepared[i];
			start(i + PREFETCH);

			const reason = await deliverTrack(tracks[i], ready, telegramId);

			if (reason) {
				failed.push({ artist: tracks[i].artist, title: tracks[i].title, reason });
			}
		}
	} finally {
		stopStatus();
	}

	return { sent: tracks.length - failed.length, total: tracks.length, failed };
}

export function sendPlaylistInfo(playlist, telegramId) {
	return telegramBot
		.sendPhoto(telegramId, playlist.photoUrl, { caption: playlist.title })
		.catch(e => console.error('Playlist cover failed:', e.message));
}
