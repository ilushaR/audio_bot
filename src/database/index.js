import mongoose from 'mongoose';

mongoose.connect(process.env.DATABASE_URL)
	.then(() => console.log('Successfully connected to database'))
	.catch((err) => {
		console.error(err);
		process.exit(1);
	});

export default mongoose;
