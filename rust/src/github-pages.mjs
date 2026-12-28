// Cache only within one inspection. A later poll may see a new attempt.
export async function githubPages(
  request,
  path,
  key = "jobs",
  cache = new Map(),
) {
  const seen = new Map();
  let size = 100,
    offset = 0,
    total;
  for (let count = 0; count < 100; count++) {
    const url = `${path}?per_page=${size}${offset ? `&page=${offset / size + 1}` : ""}`;
    let doc = cache.get(url);
    if (!doc) {
      try {
        doc = await request(url);
      } catch (error) {
        if (
          size === 10 ||
          !/50[234]|gateway|temporar/i.test(String(error.status ?? error))
        ) {
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, 10000 / size));
        size = size === 100 ? 50 : 10;
        continue;
      }
    }
    const rows = key ? doc?.[key] : doc;
    if (!Array.isArray(rows)) {
      throw new Error("Unavailable GitHub evidence");
    }
    cache.set(url, doc);
    total = doc.total_count ?? total;
    for (const row of rows) {
      seen.set(row.id ?? Symbol(), row);
    }
    offset += rows.length;
    if (total !== undefined ? seen.size >= total : rows.length < size) {
      return [...seen.values()];
    }
    if (rows.length < size) {
      break;
    }
  }
  throw new Error("Incomplete GitHub evidence");
}
