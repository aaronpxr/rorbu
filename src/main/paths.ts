import { app } from 'electron'
import { join } from 'node:path'
import { existsSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'

function ensure(dir: string): string {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  return dir
}

/** ~/.rorbu keeps models next to the user's other tools rather than buried in Application Support. */
const home = join(homedir(), '.rorbu')

export const paths = {
  get userData(): string {
    return ensure(app.getPath('userData'))
  },
  get home(): string {
    return ensure(home)
  },
  get models(): string {
    return ensure(join(home, 'models'))
  },
  get runtimes(): string {
    return ensure(join(home, 'runtimes'))
  },
  get chats(): string {
    return ensure(join(app.getPath('userData'), 'chats'))
  },
  get runs(): string {
    return ensure(join(app.getPath('userData'), 'runs'))
  },
  get designs(): string {
    return ensure(join(app.getPath('userData'), 'designs'))
  },
  get attachments(): string {
    return ensure(join(app.getPath('userData'), 'attachments'))
  },
  get indexes(): string {
    return ensure(join(app.getPath('userData'), 'indexes'))
  },
  settingsFile(): string {
    return join(app.getPath('userData'), 'settings.json')
  },
  modelIndexFile(): string {
    return join(app.getPath('userData'), 'models.json')
  },
  recentProjectsFile(): string {
    return join(app.getPath('userData'), 'recent-projects.json')
  },
  downloadsFile(): string {
    return join(app.getPath('userData'), 'downloads.json')
  },
  /** The llama-server processes Rorbu started and has not seen exit yet. */
  serverPidsFile(): string {
    return join(app.getPath('userData'), 'llama-server-pids.json')
  }
}
