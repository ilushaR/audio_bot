import mongoose from '..';

const trackSchema = mongoose.Schema({
	key: { type: String, unique: true },
	fileId: String,
});

const Track = mongoose.model('Track', trackSchema);

export default Track;
