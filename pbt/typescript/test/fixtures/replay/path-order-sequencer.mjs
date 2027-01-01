const pathOf = (file) => file.path ?? file.moduleId;

/**
 * Runs test files in path order, for Jest and Vitest. Their own sequencers start with larger files
 * and with files that failed before, so a failing file would never run after a passing one.
 */
export default class PathOrderSequencer {
  shard(files) {
    return files;
  }

  sort(files) {
    return [...files].sort((a, b) => (pathOf(a) < pathOf(b) ? -1 : 1));
  }

  cacheResults() {}
}
