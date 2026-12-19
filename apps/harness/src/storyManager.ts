import fs from 'node:fs';
import path from 'node:path';

/** Filesystem boundary for per-story Markdown repositories. Runtime state stays outside this root. */
export class StoryManager {
  readonly storiesRoot: string;
  constructor(root = process.env.STORIES_ROOT ?? './stories') {
    this.storiesRoot = path.resolve(root);
    fs.mkdirSync(this.storiesRoot, { recursive: true });
  }
  storyDir(id: string): string {
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error('Invalid story id.');
    return path.join(this.storiesRoot, id);
  }
  list(): Array<{ id: string }> {
    return fs.readdirSync(this.storiesRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(this.storiesRoot, entry.name, '.git')))
      .map((entry) => ({ id: entry.name }));
  }
  exists(id: string): boolean { return fs.existsSync(path.join(this.storyDir(id), '.git')); }
}
