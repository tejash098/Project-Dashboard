import config from "./config/env.js";
import app from "./app.js";
import connectDB from "./config/db.js";
import { connectRedis } from "./config/redis.js";
import seedAdmin from "./config/seedAdmin.js";

const PORT = config.port;

const startServer = async () => {
  console.log("[server] startup: connecting to DB…");
  await connectDB();
  console.log("[server] startup: seeding admin…");
  await seedAdmin(); // create the bootstrap admin if none exists yet
  // Not awaited: Redis is optional, and until it is ready the cache is served
  // from MongoDB (connected above), so a slow or dead Redis must not delay
  // listening. connectRedis never rejects, so nothing is left unhandled.
  console.log("[server] startup: connecting to Redis in the background…");
  connectRedis();
  app.listen(PORT, () => {
    console.log(`[server] listening on http://localhost:${PORT}`);
  });
};

startServer();