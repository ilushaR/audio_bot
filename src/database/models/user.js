import mongoose from '..';

const userSchema = mongoose.Schema({
	vkId: Number,
	telegramId: Number,
	name: String,
	surname: String,
	permission: Boolean,
	joinedAt: Date,
	linkedAt: Date,
	firstTrackAt: Date,
	lastTrackAt: Date,
	tracksSent: Number,
	tracksFailed: Number,
	pending: mongoose.Schema.Types.Mixed,
});

const User = mongoose.model('User', userSchema);

export default User;
