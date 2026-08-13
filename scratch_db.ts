import { connectDB } from './src/utils/db';
import mongoose from 'mongoose';
const check = async () => {
    await connectDB();
    const collections = await mongoose.connection.db.listCollections().toArray();
    for (const c of collections) {
        const count = await mongoose.connection.db.collection(c.name).countDocuments();
        console.log(`${c.name}: ${count}`);
    }
    process.exit(0);
}
check();
