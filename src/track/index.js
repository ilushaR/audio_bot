import telegramBot from '../bots/telegram';
import rp from 'request-promise';
import {
	createReadStream,
	createWriteStream,
	promises
} from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { v4 as uuidv4 } from 'uuid';
import text from '../text';
import { notifyAdmin } from '../alert';

const TMP_DIR = path.join(os.tmpdir(), 'audio_bot');

export async function cleanTmpDir() {
	await promises.rm(TMP_DIR, { recursive: true, force: true });
	await promises.mkdir(TMP_DIR, { recursive: true });
}

async function vkAudioRequest(method, params) {
	const query = Object.entries({ ...params, access_token: process.env.AUDIO_TOKEN, v: '5.120' })
		.filter(([, value]) => value !== undefined && value !== null)
		.map(([key, value]) => `${key}=${encodeURIComponent(value)}`)
		.join('&');

	const body = await rp(`https://api.vk.com/method/${method}?${query}`, {
		method: 'POST',
		headers: {
			'User-Agent': `${process.env.USER_AGENT}`,
		},
		json: true,
	});

	if (body.error) {
		const message = `VK ${method}: ${body.error.error_code} ${body.error.error_msg}`;

		if (body.error.error_code === 5) {
			notifyAdmin('vk_auth', `AUDIO_TOKEN не работает, нужен новый. ${message}`);
		}

		throw new Error(message);
	}

	return body.response;
}

function getThumb(album) {
	const thumb = album && album.thumb;

	return thumb ? thumb.photo_300 || thumb.photo_270 : undefined;
}

export async function getTracks(params) {
	function convertFormat(url) {
		if (/\.m3u8\?/.test(url)) {
			url = url.replace('/index.m3u8', '.mp3').split('/');
			const deleteIndex = -1 !== url.indexOf('audios') ? 1 : 0;
			url.splice(url.length - (2 + deleteIndex), 1);
			url = url.join('/');
		}

		return url;
	}

	const response = await vkAudioRequest('audio.get', params);
	console.log('audio.get', response);


	return response.items.filter(({ url }) => url).map(({ artist, title, url, album, id, duration }) => ({ artist, title, url: convertFormat(url), album, id, duration, thumb: getThumb(album) }));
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

export async function getPlaylistInfo(link) {
	const queryParams = new URL(link).searchParams;
	const playlist = queryParams.get('act');
	const accessKey = queryParams.get('access_hash');
	const [ownerId, playlistId] = playlist.replace('audio_playlist', '').split('_');
	const response = await vkAudioRequest('audio.getPlaylistById', { owner_id: ownerId, playlist_id: playlistId, access_key: accessKey });

	console.log('audio.getPlaylistById', response);
	const name = response.title;
	const photoUrl = response.photo ? response.photo.photo_1200 : text.links.playlistPhoto;

	if (!accessKey) {
		return { ownerId, playlistId, title: name, photoUrl };
	}

	const mainArtists = response.main_artists.map(artist => artist.name).join(', ');
	const featuredArtists = response.featured_artists ? response.featured_artists.map(artist => artist.name).join(', ') : '';
	const artist = featuredArtists ? `${mainArtists} feat. ${featuredArtists}` : mainArtists;

	return { ownerId, playlistId, accessKey, title: `${artist} - ${name}`, photoUrl };
}

export async function getAudiosInfo(tracks) {
	const audios = tracks.map(({ audio }) => audio.release_audio_id || `${audio.owner_id}_${audio.id}`);

	console.log('tracks', tracks);
	console.log('audios', audios);
	// console.log('tracks.map', tracks.map(({ audio }) => ({
	// 	url: audio.url,
	// 	artist: audio.artist,
	// 	title: audio.title,
	// })))
	//
	// return tracks.map(({ audio }) => ({
	// 	url: audio.url,
	// 	artist: audio.artist,
	// 	title: audio.title,
	// }));

	const response = await vkAudioRequest('audio.getById', { audios: audios.join(',') });

	console.log('audio.getById', response);

	if (audios.length !== response.length) {
		console.error('Audios length mismatch', audios, response);
		throw new Error('Audios length mismatch');
	}

	return response.map(a => ({
		url: a.url,
		artist: a.artist,
		title: a.title,
		duration: a.duration,
		thumb: getThumb(a.album),
	}));
}

export async function sendTracks(tracks, telegramId) {
	for (const track of tracks) {
		await sendTrack(track, telegramId);
	}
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

function downloadDirect(url, filepath) {
	return new Promise((resolve, reject) => {
		const request = rp(url);
		request.catch(() => {});

		request
			.on('response', (res) => {
				if (res.statusCode !== 200) {
					request.abort();
					reject(new Error(`HTTP ${res.statusCode} ${url.split('?')[0]}`));
				}
			})
			.on('error', reject)
			.pipe(createWriteStream(filepath))
			.on('finish', resolve)
			.on('error', reject);
	});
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

function isBlockedByUser(e) {
	return e.code === 'ETELEGRAM' && e.response && e.response.body && e.response.body.error_code === 403;
}

async function sendTrack(track, telegramId) {
	const { url, artist, title, duration, thumb } = track;
	console.log('Track:', track);

	const base = path.join(TMP_DIR, `${uuidv4()}-${Date.now()}`);

	try {
		const filepath = await downloadAudio(url, base);
		const thumbPath = thumb ? await downloadThumb(thumb, `${base}.jpg`) : undefined;

		await sendAudioFile(telegramId, filepath, { artist, title, duration, thumbPath });
	} catch (e) {
		console.error(e);

		if (!isBlockedByUser(e)) {
			notifyAdmin('send_track', `не отправился трек ${artist} - ${title}: ${e.message}`.slice(0, 1000));
		}

		await telegramBot
			.sendMessage(telegramId, text.messages.sendTrackError({ artist, title }))
			.catch(err => console.error('Error message failed:', err.message));
	}

	await Promise.all(['.mp3', '.m4a', '.jpg'].map(ext => promises.rm(`${base}${ext}`, { force: true })));
}

export function sendPlaylistInfo(playlist, telegramId) {
	return telegramBot.sendPhoto(telegramId, playlist.photoUrl, { caption: playlist.title });
}
