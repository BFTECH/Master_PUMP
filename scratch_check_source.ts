import { connectDB } from './src/utils/db';
import SignalSourceModeConfig from './src/models/SignalSourceModeConfig';

const check = async () => {
    await connectDB();
    const doc = await SignalSourceModeConfig.findOne({ key: 'signal_source_mode' }).lean();
    console.log("Current Signal Source Mode Config:", doc);
    process.exit(0);
}
check();
