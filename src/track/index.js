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
const GROUP_SIZE = 10;
const PLAYLIST_LIMIT = 500;
const RELEASE_DURATION_TOLERANCE = 3;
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
		key: `${audio.owner_id}_${audio.id}`,
		ref: `${audio.owner_id}_${audio.id}${audio.access_key ? `_${audio.access_key}` : ''}`,
		url: audio.url || undefined,
		artist: audio.artist,
		title: audio.title,
		duration: audio.duration,
		thumb: getThumb(audio.album),
	};
}

export async function getTracks(params) {
	const items = [];
	let total = 0;

	do {
		const response = await vkAudioRequest('audio.get', { ...params, count: 200, offset: items.length });
		total = response.count;

		if (!response.items.length) {
			break;
		}

		items.push(...response.items);
	} while (items.length < Math.min(total, PLAYLIST_LIMIT));

	console.log('audio.get', items.length, 'of', total);

	return { tracks: items.slice(0, PLAYLIST_LIMIT).map(toTrack), total };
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

async function getByIds(ids) {
	const byId = new Map();

	if (!ids.length) {
		return byId;
	}

	const response = await vkAudioRequest('audio.getById', { audios: ids.join(',') });

	for (const audio of response) {
		byId.set(`${audio.owner_id}_${audio.id}`, audio);

		if (audio.release_audio_id) {
			byId.set(audio.release_audio_id, audio);
		}
	}

	return byId;
}

export async function getAudiosInfo(attachments) {
	const requested = attachments.map(({ audio }) => ({
		id: `${audio.owner_id}_${audio.id}`,
		query: `${audio.owner_id}_${audio.id}${audio.access_key ? `_${audio.access_key}` : ''}`,
		releaseId: audio.release_audio_id,
		artist: audio.artist,
		title: audio.title,
		duration: audio.duration,
	}));
	const sameRecording = (release, duration) => release && (!duration || Math.abs(release.duration - duration) <= RELEASE_DURATION_TOLERANCE);

	const copies = await getByIds([...new Set(requested.map(({ query }) => query))]).catch((e) => {
		if (e instanceof VkApiError && e.code === 5) {
			throw e;
		}

		console.warn('audio.getById by copies failed, using releases:', e.message);

		return new Map();
	});
	const missing = requested.filter(({ id, releaseId }) => releaseId && !(copies.get(id) && copies.get(id).url));
	const releases = await getByIds([...new Set(missing.map(({ releaseId }) => releaseId))]);
	console.log('audio.getById', requested.length, 'requested,', missing.length, 'via release');

	return requested.map(({ id, releaseId, artist, title, duration }) => {
		const copy = copies.get(id);
		const release = releases.get(releaseId);
		const audio = copy && copy.url ? copy : (sameRecording(release, duration) ? release : copy);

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

function ffmpeg(url, coverPath, outputArgs) {
	return new Promise((resolve, reject) => {
		const ff = spawn('ffmpeg', [
			'-nostdin',
			'-loglevel', 'error',
			'-reconnect', '1',
			'-reconnect_streamed', '1',
			'-reconnect_delay_max', '5',
			'-headers', 'Referer: https://vk.com/\r\nUser-Agent: Mozilla/5.0\r\n',
			'-i', url,
			...(coverPath ? ['-i', coverPath, '-map', '0:a:0', '-map', '1:v:0', '-disposition:v:0', 'attached_pic'] : ['-map', '0:a:0']),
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

function tagArgs({ artist, title }) {
	return ['-metadata', `title=${title || ''}`, '-metadata', `artist=${artist || ''}`];
}

async function downloadAudio(track, base, coverPath) {
	const { url } = track;
	const direct = getMp3FromM3u8(url);

	if (/\.mp3$/.test(new URL(direct).pathname)) {
		try {
			await downloadDirect(direct, `${base}.mp3`);

			return `${base}.mp3`;
		} catch (err) {
			console.warn('Direct download failed, fallback to ffmpeg:', err.message);
		}
	}

	const attempts = [
		...(coverPath ? [{ cover: coverPath, ext: '.m4a', args: ['-c', 'copy', '-movflags', '+faststart'] }] : []),
		{ ext: '.m4a', args: ['-c:a', 'copy', '-movflags', '+faststart'] },
		{ cover: coverPath, ext: '.mp3', args: ['-c:a', 'libmp3lame', '-b:a', '320k', ...(coverPath ? ['-c:v', 'copy', '-id3v2_version', '3'] : [])] },
	];

	for (let i = 0; i < attempts.length; i++) {
		const { cover, ext, args } = attempts[i];

		try {
			await ffmpeg(url, cover, [...args, ...tagArgs(track), '-y', `${base}${ext}`]);

			return `${base}${ext}`;
		} catch (err) {
			if (i === attempts.length - 1) {
				throw err;
			}

			console.warn(`ffmpeg attempt ${i + 1} failed:`, err.message.slice(0, 300));
		}
	}

	return undefined;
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
		const thumbPath = track.thumb ? await downloadThumb(track.thumb, `${base}.jpg`) : undefined;
		const filepath = await downloadAudio(track, base, thumbPath);
		const { size } = await promises.stat(filepath);

		if (size > TELEGRAM_MAX_SIZE) {
			await removeFiles(base);

			return { reason: text.reasons.tooLarge };
		}

		return { base, filepath, thumbPath };
	} catch (e) {
		console.error(e);
		await removeFiles(base);
		notifyAdmin('send_track', `не скачался трек ${track.artist} - ${track.title}: ${e.message}`.slice(0, 1000));

		return { reason: text.reasons.failed };
	}
}

function fileOptions(artist, title, filepath) {
	const extension = path.extname(filepath);

	return {
		filename: `${artist} - ${title}`.replace(/[\\/]/g, ' ') + extension,
		contentType: extension === '.m4a' ? 'audio/mp4' : 'audio/mpeg',
	};
}

function thumbPart(thumbPath) {
	return {
		value: createReadStream(thumbPath),
		options: { filename: 'thumb.jpg', contentType: 'image/jpeg' },
	};
}

function sendAudioGroup(telegramId, items) {
	const formData = {};
	const media = items.map(({ track, prepared }, i) => {
		const item = { type: 'audio', performer: track.artist, title: track.title };

		if (track.duration) {
			item.duration = track.duration;
		}

		if (prepared.fileId) {
			return { ...item, media: prepared.fileId };
		}

		formData[`audio${i}`] = {
			value: createReadStream(prepared.filepath),
			options: fileOptions(track.artist, track.title, prepared.filepath),
		};

		if (prepared.thumbPath) {
			formData[`thumb${i}`] = thumbPart(prepared.thumbPath);
			item.thumbnail = `attach://thumb${i}`;
		}

		return { ...item, media: `attach://audio${i}` };
	});

	return telegramBot._request('sendMediaGroup', {
		qs: { chat_id: telegramId, media: JSON.stringify(media) },
		formData: Object.keys(formData).length ? formData : undefined,
	});
}

function sendAudioFile(telegramId, filepath, { artist, title, duration, thumbPath }) {
	const [formData] = telegramBot._formatSendData('audio', filepath, fileOptions(artist, title, filepath));
	const qs = { chat_id: telegramId, performer: artist, title };

	if (duration) {
		qs.duration = duration;
	}

	if (thumbPath) {
		formData.thumbnail_file = thumbPart(thumbPath);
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

export const RETRY_PREFIX = 'r:';

function retryMarkup(track, reason) {
	const data = track.ref ? `${RETRY_PREFIX}${track.ref}` : '';

	if (reason !== text.reasons.failed || !data || Buffer.byteLength(data) > 64) {
		return {};
	}

	return { reply_markup: JSON.stringify({ inline_keyboard: [[{ text: text.buttons.retry, callback_data: data }]] }) };
}

function tellAboutFailure(telegramId, track, reason) {
	return telegramBot
		.sendMessage(telegramId, text.messages.trackFailed(track, reason), retryMarkup(track, reason))
		.catch(err => console.error('Error message failed:', err.message));
}

export function parseVkLinks(message) {
	const links = (message.match(/(?:https?:\/\/)?(?:m\.)?vk\.(?:com|ru)\/\S+/gi) || [])
		.map(link => (/^https?:\/\//i.test(link) ? link : `https://${link}`));
	const playlistLink = links.find(link => /audio_playlist|\/music\/(?:playlist|album)\//i.test(link));

	if (playlistLink) {
		return { playlistLink };
	}

	const audios = links
		.map(link => link.match(/\/audio(-?\d+)_(\d+)(?:_([0-9a-z]+))?/i))
		.filter(Boolean)
		.map(([, ownerId, id, accessKey]) => ({ audio: { owner_id: Number(ownerId), id: Number(id), access_key: accessKey } }));

	return audios.length ? { audios } : null;
}

export function audioFromRef(ref) {
	const [ownerId, id, accessKey] = ref.split('_');

	return { audio: { owner_id: Number(ownerId), id: Number(id), access_key: accessKey } };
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

async function deliverChunk(tracks, prepared, telegramId) {
	const reasons = prepared.map(p => p.reason || null);

	for (let j = 0; j < tracks.length; j++) {
		if (reasons[j]) {
			await tellAboutFailure(telegramId, tracks[j], reasons[j]);
		}
	}

	const ready = prepared.map((p, j) => ({ p, j })).filter(({ p }) => !p.reason);

	if (ready.length < 2) {
		for (const { p, j } of ready) {
			reasons[j] = await deliverTrack(tracks[j], p, telegramId);
		}

		return reasons;
	}

	try {
		const messages = await sendAudioGroup(telegramId, ready.map(({ p, j }) => ({ track: tracks[j], prepared: p })));
		messages.forEach((message, i) => rememberFileId(tracks[ready[i].j].key, message));
	} catch (e) {
		if (telegramErrorCode(e) === 403) {
			ready.forEach(({ j }) => { reasons[j] = text.reasons.failed; });
			await Promise.all(ready.map(({ p }) => removeFiles(p.base)));

			return reasons;
		}

		console.warn('Media group failed, sending one by one:', e.message);

		for (const { p, j } of ready) {
			reasons[j] = await deliverTrack(tracks[j], p, telegramId);
		}

		return reasons;
	}

	await Promise.all(ready.map(({ p }) => removeFiles(p.base)));

	return reasons;
}

function prepareChunk(chunk) {
	return Promise.all(chunk.map(track => prepareTrack(track).catch(e => {
		console.error(e);

		return { reason: text.reasons.failed };
	})));
}

export async function sendTracks(tracks, telegramId, { onProgress } = {}) {
	const chunks = [];

	for (let i = 0; i < tracks.length; i += GROUP_SIZE) {
		chunks.push(tracks.slice(i, i + GROUP_SIZE));
	}

	const failed = [];
	const stopStatus = keepUploadStatus(telegramId);
	let processed = 0;

	try {
		let next = chunks.length ? prepareChunk(chunks[0]) : null;

		for (let k = 0; k < chunks.length; k++) {
			const prepared = await next;
			next = k + 1 < chunks.length ? prepareChunk(chunks[k + 1]) : null;

			const reasons = await deliverChunk(chunks[k], prepared, telegramId);
			reasons.forEach((reason, j) => {
				if (reason) {
					failed.push({ artist: chunks[k][j].artist, title: chunks[k][j].title, reason });
				}
			});

			processed += chunks[k].length;

			if (onProgress && k + 1 < chunks.length) {
				onProgress(processed, tracks.length);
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
