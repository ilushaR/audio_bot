function plural(n, one, few, many) {
	const mod10 = n % 10;
	const mod100 = n % 100;

	if (mod10 === 1 && mod100 !== 11) {
		return one;
	}

	if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) {
		return few;
	}

	return many;
}

const tracks = n => `${n} ${plural(n, 'трек', 'трека', 'треков')}`;
const trackName = ({ artist, title }) => `«${artist} — ${title}»`;

const text = {
	buttons: {
		connectTelegram: 'Подключить Telegram',
		openTelegram: 'Открыть Telegram',
		openVk: 'Открыть бота в ВК',
		joinGroup: 'Вступить в группу',
	},
	messages: {
		welcome: name => `Привет, ${name}! Я пересылаю музыку из ВК в Telegram.\n\nСначала подключи Telegram: нажми кнопку ниже, а в Telegram — «Запустить».`,
		welcomeBack: name => `С возвращением, ${name}! Присылай треки — отправлю их в Telegram.`,
		linkTelegram: 'Чтобы получать треки, подключи Telegram: нажми кнопку ниже, а в Telegram — «Запустить».',
		linkTelegramPending: 'Чтобы получить музыку, подключи Telegram: нажми кнопку ниже, а в Telegram — «Запустить». Как только подключишь, сразу пришлю туда то, что ты отправил.',
		notMember: 'Чтобы пользоваться ботом, вступи в группу и пришли трек ещё раз.',
		help: 'Пришли мне аудиозапись, перешли сообщение с треками или ссылку на плейлист — отправлю всё в Telegram.',
		linked: 'Telegram подключён ✅ Присылай треки — они будут приходить в Telegram.',
		linkedPrefix: 'Telegram подключён ✅\n',
		accepted: n => `Принял ${tracks(n)}, отправляю в Telegram ⏳`,
		playlistAccepted: (title, n, total) => `Плейлист «${title}»: ${total > n ? `первые ${tracks(n)} из ${total}` : tracks(n)}, отправляю в Telegram ⏳`,
		progress: (title, sent, total) => `${title ? `Плейлист «${title}»: о` : 'О'}тправил ${sent} из ${total} ⏳`,
		done: (name, sent, total) => (sent === total
			? `${name}, готово: ${tracks(sent)} в Telegram 🎧`
			: `${name}, отправил ${sent} из ${total}.`),
		failedList: failed => `Не получилось:\n${failed.map(f => `• ${trackName(f)} — ${f.reason}`).join('\n')}`,
		emptyPlaylist: 'В этом плейлисте нет доступных треков.',
		serviceDown: 'Сейчас не получается забрать музыку из ВК. Уже чиним — попробуй чуть позже.',
		error: 'Что-то пошло не так. Попробуй ещё раз чуть позже.',
		tgStart: 'Я пересылаю музыку из ВК в Telegram.\n\nОткрой бота в ВК и пришли ему трек — он пришлёт кнопку для подключения.',
		tgLinked: 'Telegram подключён ✅\n\nТеперь присылай треки боту в ВК — они будут приходить сюда.',
		tgLinkedPending: 'Telegram подключён ✅\n\nСейчас пришлю то, что ты отправил в ВК. Дальше присылай треки боту в ВК — они будут приходить сюда.',
		tgBadLink: 'Ссылка для подключения не подошла. Открой бота в ВК и нажми «Подключить Telegram» ещё раз.',
		tgHelp: 'Треки сюда присылает бот из ВК: открой его и отправь аудиозапись, сообщение с треками или ссылку на плейлист.',
		trackFailed: (track, reason) => `Не получилось отправить ${trackName(track)}: ${reason}.`,
	},
	reasons: {
		unavailable: 'трек недоступен в ВК',
		tooLarge: 'файл больше 50 МБ, Telegram такие не принимает',
		failed: 'ошибка при загрузке',
	},
	profile: {
		description: 'Пересылаю музыку из ВКонтакте в Telegram 🎧\n\n1. Вступи в группу бота в ВК: vk.com/vk_audio_bot\n2. Пришли туда трек, сообщение с треками или ссылку на плейлист — бот даст кнопку для подключения\n3. Нажми «Запустить» здесь — и музыка придёт в этот чат',
		shortDescription: 'Пересылаю музыку из ВКонтакте в Telegram 🎧',
		commands: [
			{ command: 'start', description: 'Начать' },
			{ command: 'help', description: 'Как пользоваться' },
		],
	},
	links: {
		vkGroup: 'https://vk.com/vk_audio_bot',
		playlistPhoto: 'https://ekladata.com/6-bNerboUhGPRXm5HP5WbbigaP8@1184x1184.jpg',
		telegram: 'https://t.me/ilushaR_bot',
		vkMessage: 'https://vk.com/im?sel=-184374271',
	},
};

export default text;
