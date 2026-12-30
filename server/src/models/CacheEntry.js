import mongoose from "mongoose";

/**
 * Mongoose schema for one cached value — the MongoDB tier behind Redis (see
 * services/cache.js). Disposable by design: the collection can be emptied at
 * any time and the only cost is a refetch.
 *
 * `value` is an opaque string (callers JSON.stringify beforehand), matching
 * what Redis stores, so either tier can answer for the other.
 */
const cacheEntrySchema = new mongoose.Schema({
  key: {
    type: String,
    required: true,
    unique: true,
  },
  value: {
    type: String,
    required: true,
  },
  // TTL index: MongoDB deletes the document once this moment passes. The sweep
  // only runs about once a minute, so readers must still check the date.
  expiresAt: {
    type: Date,
    required: true,
    expires: 0,
  },
});

const CacheEntry = mongoose.model("CacheEntry", cacheEntrySchema);

export default CacheEntry;
